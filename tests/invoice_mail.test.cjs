// Barn Office invoice email, reminder, and receipt resend. Real SQL (PGlite). Resend is stubbed.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.BILLING_LINK_PAY_LIMIT = "10000";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const mail = require("../dist/lib/transactionalEmail");
const { isPayToken } = require("../dist/lib/billing/payToken");

const ben = "b2222222-2222-4222-8222-222222222222";
const other = "c3333333-3333-4333-8333-333333333333";
const tokens = new Map();
let db, database, server, origin, stable, otherStable;
const sent = [];

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id,email) values($1,$2),($3,$4)", [ben, "ben@example.test", other, "other@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [ben, "ben@example.test", "Ben", "Bishop"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [other, "other@example.test", "Other", "Owner"]);
  tokens.set(ben, auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" }));
  tokens.set(other, auth.createSession({ id: other, username: "other@example.test", displayName: "Other Owner", role: "member", email: "other@example.test" }));
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  const created = await call("/api/workspaces", { body: { name: "Mail Barn" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  stable = created.data.stable.id;
  const setup = await sb("/setup", {
    method: "PUT",
    body: {
      legalName: "Bishop Racing LLC",
      businessType: "company",
      email: "office@bishop.test",
      statementName: "BISHOP RACING",
      invoicePrefix: "BR",
      termsDays: 15,
      acceptTerms: true,
      payoutToken: "btok_ok",
      payoutHolder: "Bishop Racing LLC",
    },
  });
  assert.equal(setup.status, 200, JSON.stringify(setup.data));
  const otherCreated = await call("/api/workspaces", { who: other, body: { name: "Other Barn" } });
  assert.equal(otherCreated.status, 201, JSON.stringify(otherCreated.data));
  otherStable = otherCreated.data.stable.id;
});

after(async () => {
  mail.useTransactionalEmailFetch(null);
  delete process.env.EMAIL_PROVIDER;
  delete process.env.RESEND_API_KEY;
  delete process.env.EMAIL_FROM;
  delete process.env.TRANSACTIONAL_EMAIL_LIVE;
  for (const token of tokens.values()) auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { body, method, who = ben, barn = stable } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: {
      Authorization: "Bearer " + tokens.get(who),
      "Content-Type": "application/json",
      "X-Stayblz-Stable": barn,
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

function enableMail() {
  process.env.EMAIL_PROVIDER = "resend";
  process.env.RESEND_API_KEY = "re_test_not_a_real_key";
  process.env.EMAIL_FROM = "Stayblz <no-reply@stayblz-app.com>";
  process.env.TRANSACTIONAL_EMAIL_LIVE = "on";
  sent.length = 0;
  mail.useTransactionalEmailFetch(async (url, init) => {
    sent.push({ url: String(url), body: JSON.parse(String(init.body)) });
    return { ok: true, status: 200, json: async () => ({ id: "email_1" }) };
  });
}

async function importedOpenInvoice(suffix = "100") {
  const client = await sb("/clients", { body: { name: "Imported Owner " + suffix, email: `imported.owner.${suffix}@example.test` } });
  assert.equal(client.status, 201, JSON.stringify(client.data));
  const invoiceId = (
    await db.query(
      `insert into billing_invoices (issuer, stable_id, kind, status, number, client_id, bill_to, total_cents, subtotal_cents, amount_paid_cents, due_on, memo)
       values ('stable', $1, 'stable', 'open', $3, $2, '{"name":"Imported Owner"}', 18000, 18000, 0, '2026-12-01', 'Please pay by Friday. Imported from QuickBooks. Not sent.')
       returning id`,
      [stable, client.data.client.id, "QB-" + suffix],
    )
  ).rows[0].id;
  await db.query(
    `insert into billing_invoice_lines (invoice_id, position, category, description, quantity, unit_cents, amount_cents)
     values ($1, 0, 'other', 'Imported QuickBooks balance', 1, 18000, 18000)`,
    [invoiceId],
  );
  return { clientId: client.data.client.id, invoiceId };
}

test("GET invoice lists email actions, and an imported open invoice can be emailed without changing number or status", async () => {
  enableMail();
  const { invoiceId } = await importedOpenInvoice();
  const before = await sb(`/invoices/${invoiceId}`);
  assert.equal(before.status, 200, JSON.stringify(before.data));
  assert.equal(before.data.invoice.status, "open");
  assert.equal(before.data.invoice.number, "QB-100");
  assert.equal(before.data.invoice.emailActions.emailInvoice, true);
  assert.equal(before.data.invoice.emailActions.sendReminder, true);
  assert.equal(before.data.invoice.emailActions.resendReceipt, false);
  assert.equal(before.data.invoice.emailActions.sendDraft, false);
  assert.equal(before.data.invoice.emailActions.recipient, "imported.owner.100@example.test");
  assert.equal(before.data.invoice.billTo.email, undefined);
  assert.match(before.data.invoice.memo, /Imported from QuickBooks\. Not sent\./);

  const unconfirmed = await sb(`/invoices/${invoiceId}/email`, { body: {} });
  assert.equal(unconfirmed.status, 400);
  assert.equal(unconfirmed.data.code, "confirm_required");
  assert.equal(sent.length, 0);

  const emailed = await sb(`/invoices/${invoiceId}/send`, { body: { confirm: true } });
  assert.equal(emailed.status, 200, JSON.stringify(emailed.data));
  assert.equal(emailed.data.delivered, true);
  assert.equal(emailed.data.invoice.status, "open");
  assert.equal(emailed.data.invoice.number, "QB-100");
  assert.equal(isPayToken(emailed.data.invoice.payToken), true);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].body.to, ["imported.owner.100@example.test"]);
  assert.match(sent[0].body.html, new RegExp("/pay/" + emailed.data.invoice.payToken));
  assert.match(sent[0].body.text, /Please pay by Friday/);
  assert.equal(sent[0].body.text.includes("Imported from QuickBooks"), false);
  assert.equal(sent[0].body.html.includes("Imported from QuickBooks"), false);
  assert.equal(emailed.data.emailActions.recipient, "imported.owner.100@example.test");

  const skipMail = await sb(`/invoices/${invoiceId}/send`, { body: { confirm: true, email: false } });
  assert.equal(skipMail.status, 409);
  assert.equal(skipMail.data.code, "invoice_not_draft");
  const textAsk = await sb(`/invoices/${invoiceId}/send`, { body: { confirm: true, sms: true } });
  assert.equal(textAsk.status, 409);
  assert.equal(textAsk.data.code, "invoice_not_draft");
  assert.equal(sent.length, 1);

  const pay = await fetch(origin + "/api/pay/" + emailed.data.invoice.payToken);
  const payBody = await pay.json();
  assert.equal(pay.status, 200, JSON.stringify(payBody));
  assert.equal(payBody.invoice.number, "QB-100");
  assert.equal(payBody.invoice.memo, "Please pay by Friday.");
  assert.equal(String(payBody.invoice.memo).includes("Imported from QuickBooks"), false);

  sent.length = 0;
  const reminded = await sb(`/invoices/${invoiceId}/remind`, { body: { confirm: true } });
  assert.equal(reminded.status, 200, JSON.stringify(reminded.data));
  assert.equal(reminded.data.invoice.payToken, emailed.data.invoice.payToken);
  assert.equal(sent[0].body.text.includes("Imported from QuickBooks"), false);
  assert.equal(sent[0].body.html.includes("Imported from QuickBooks"), false);

  const again = await sb(`/invoices/${invoiceId}/email`, { body: { confirm: true } });
  assert.equal(again.status, 409);
  assert.equal(again.data.code, "already_sent");
  assert.equal(sent.length, 1);

  const otherBarn = await sb(`/invoices/${invoiceId}/email`, { who: other, barn: otherStable, body: { confirm: true } });
  assert.equal(otherBarn.status, 404);
});

test("a payment reminder emails the pay link, and a paid invoice can resend a receipt", async () => {
  enableMail();
  const client = await sb("/clients", { body: { name: "Remind Client", email: "remind.client@example.test" } });
  const draft = await sb("/invoices", {
    body: { clientId: client.data.client.id, lines: [{ category: "board", description: "Board", quantity: 1, unitCents: 22000 }] },
  });
  const issued = await sb(`/invoices/${draft.data.invoice.id}/send`, { body: {} });
  assert.equal(issued.status, 200, JSON.stringify(issued.data));
  sent.length = 0;

  const open = await sb(`/invoices/${draft.data.invoice.id}`);
  assert.equal(open.data.invoice.emailActions.sendReminder, true);
  const reminded = await sb(`/invoices/${draft.data.invoice.id}/remind`, { body: { confirm: true } });
  assert.equal(reminded.status, 200, JSON.stringify(reminded.data));
  assert.equal(reminded.data.delivered, true);
  assert.equal(reminded.data.invoice.status, "open");
  assert.equal(reminded.data.invoice.number, issued.data.invoice.number);
  assert.equal(sent.length, 1);
  assert.match(sent[0].body.subject, /reminder/i);
  assert.equal(isPayToken(reminded.data.invoice.payToken), true);
  assert.match(sent[0].body.html, new RegExp("/pay/" + reminded.data.invoice.payToken));
  assert.match(sent[0].body.text, new RegExp("/pay/" + reminded.data.invoice.payToken));

  const paidId = (
    await db.query(
      `insert into billing_invoices (issuer, stable_id, kind, status, number, client_id, bill_to, total_cents, subtotal_cents, amount_paid_cents, paid_at)
       values ('stable', $1, 'stable', 'paid', 'BR-PAID', $2, '{"name":"Remind Client","email":"remind.client@example.test"}', 22000, 22000, 22000, now())
       returning id`,
      [stable, client.data.client.id],
    )
  ).rows[0].id;
  const paid = await sb(`/invoices/${paidId}`);
  assert.equal(paid.data.invoice.emailActions.resendReceipt, true);
  assert.equal(paid.data.invoice.emailActions.sendReminder, false);
  sent.length = 0;
  const receipt = await sb(`/invoices/${paidId}/receipt`, { body: { confirm: true } });
  assert.equal(receipt.status, 200, JSON.stringify(receipt.data));
  assert.equal(receipt.data.delivered, true);
  assert.equal(receipt.data.invoice.status, "paid");
  assert.equal(sent.length, 1);
  assert.match(sent[0].body.subject, /Receipt/);
});

test("email that cannot be delivered is not reported as sent", async () => {
  mail.useTransactionalEmailFetch(null);
  delete process.env.EMAIL_PROVIDER;
  delete process.env.RESEND_API_KEY;
  delete process.env.EMAIL_FROM;
  delete process.env.TRANSACTIONAL_EMAIL_LIVE;
  const { invoiceId } = await importedOpenInvoice("200");
  const failed = await sb(`/invoices/${invoiceId}/email`, { body: { confirm: true } });
  assert.equal(failed.status, 503, JSON.stringify(failed.data));
  assert.equal(failed.data.code, "email_unavailable");
  assert.equal(failed.data.delivered, false);
  const history = await db.query("select event from billing_events where invoice_id=$1 and event='invoice.emailed'", [invoiceId]);
  assert.equal(history.rows.length, 0);
});

test("a barn without payment setup can email an imported invoice and the minted pay link opens", async () => {
  enableMail();
  const clientId = (
    await db.query("insert into billing_clients(stable_id, name, email) values ($1, 'No Setup Owner', 'nosetup.owner@example.test') returning id", [otherStable])
  ).rows[0].id;
  const invoiceId = (
    await db.query(
      `insert into billing_invoices (issuer, stable_id, kind, status, number, client_id, bill_to, total_cents, subtotal_cents, amount_paid_cents, due_on, memo)
       values ('stable', $1, 'stable', 'open', 'QB-NOSETUP', $2, '{"name":"No Setup Owner"}', 9000, 9000, 0, '2026-12-15', 'Imported from QuickBooks. Not sent.')
       returning id`,
      [otherStable, clientId],
    )
  ).rows[0].id;
  await db.query(
    `insert into billing_invoice_lines (invoice_id, position, category, description, quantity, unit_cents, amount_cents)
     values ($1, 0, 'other', 'Imported QuickBooks balance', 1, 9000, 9000)`,
    [invoiceId],
  );
  const emailed = await sb(`/invoices/${invoiceId}/email`, { who: other, barn: otherStable, body: { confirm: true } });
  assert.equal(emailed.status, 200, JSON.stringify(emailed.data));
  assert.equal(emailed.data.delivered, true);
  assert.equal(emailed.data.invoice.number, "QB-NOSETUP");
  assert.equal(emailed.data.invoice.status, "open");
  assert.equal(isPayToken(emailed.data.invoice.payToken), true);
  const pay = await fetch(origin + "/api/pay/" + emailed.data.invoice.payToken);
  const payBody = await pay.json();
  assert.equal(pay.status, 200, JSON.stringify(payBody));
  assert.equal(payBody.invoice.number, "QB-NOSETUP");
  assert.equal(payBody.invoice.status, "open");
  assert.equal(payBody.invoice.due, 9000);
  assert.equal(payBody.canPayOnline, false);
});

test("an existing short pay token is reused in the invoice email and the reminder", async () => {
  enableMail();
  const client = await sb("/clients", { body: { name: "Short Token Owner", email: "short.token@example.test" } });
  assert.equal(client.status, 201, JSON.stringify(client.data));
  const shortToken = "k7Qm2nX9pL4vR8wY3tZ1uA";
  const invoiceId = (
    await db.query(
      `insert into billing_invoices (issuer, stable_id, kind, status, number, client_id, bill_to, total_cents, subtotal_cents, amount_paid_cents, due_on, pay_token, memo)
       values ('stable', $1, 'stable', 'open', 'QB-SHORT', $2, '{"name":"Short Token Owner"}', 11000, 11000, 0, '2026-12-20', $3, 'Imported from QuickBooks. Not sent.')
       returning id`,
      [stable, client.data.client.id, shortToken],
    )
  ).rows[0].id;
  await db.query(
    `insert into billing_invoice_lines (invoice_id, position, category, description, quantity, unit_cents, amount_cents)
     values ($1, 0, 'other', 'Imported QuickBooks balance', 1, 11000, 11000)`,
    [invoiceId],
  );
  const emailed = await sb(`/invoices/${invoiceId}/email`, { body: { confirm: true } });
  assert.equal(emailed.status, 200, JSON.stringify(emailed.data));
  assert.equal(emailed.data.invoice.payToken, shortToken);
  assert.equal(sent.length, 1);
  assert.match(sent[0].body.text, /\/pay\/k7Qm2nX9pL4vR8wY3tZ1uA/);
  assert.match(sent[0].body.html, /\/pay\/k7Qm2nX9pL4vR8wY3tZ1uA/);
  const stored = await db.query("select pay_token from billing_invoices where id=$1", [invoiceId]);
  assert.equal(stored.rows[0].pay_token, shortToken);

  sent.length = 0;
  const reminded = await sb(`/invoices/${invoiceId}/remind`, { body: { confirm: true } });
  assert.equal(reminded.status, 200, JSON.stringify(reminded.data));
  assert.equal(reminded.data.invoice.payToken, shortToken);
  assert.equal(sent.length, 1);
  assert.match(sent[0].body.text, /\/pay\/k7Qm2nX9pL4vR8wY3tZ1uA/);
  assert.match(sent[0].body.html, /\/pay\/k7Qm2nX9pL4vR8wY3tZ1uA/);
});

test("a history write failure after mail leaves still reports success", async () => {
  enableMail();
  const { invoiceId } = await importedOpenInvoice("300");
  const originalFrom = supabase.from.bind(supabase);
  supabase.from = (table) => {
    const query = originalFrom(table);
    if (table !== "billing_events") return query;
    const insert = query.insert.bind(query);
    query.insert = (row) => {
      insert(row);
      query.then = (resolve, reject) => Promise.resolve({ data: null, error: { message: "forced history failure" } }).then(resolve, reject);
      return query;
    };
    return query;
  };
  try {
    const emailed = await sb(`/invoices/${invoiceId}/email`, { body: { confirm: true } });
    assert.equal(emailed.status, 200, JSON.stringify(emailed.data));
    assert.equal(emailed.data.delivered, true);
    assert.equal(sent.length, 1);
  } finally {
    supabase.from = originalFrom;
  }
});
