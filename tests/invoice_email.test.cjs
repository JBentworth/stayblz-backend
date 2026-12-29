// Barn Office invoice email. Real SQL (PGlite) through the real API. Resend is stubbed; nothing leaves the test.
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

const ben = "b2222222-2222-4222-8222-222222222222";
const tokens = new Map();
let db, database, server, origin, stable;
const sent = [];

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id,email) values($1,$2)", [ben, "ben@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [ben, "ben@example.test", "Ben", "Bishop"]);
  tokens.set(ben, auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" }));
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

test("saving a draft never emails; Send emails the client a pay link", async () => {
  enableMail();
  const client = await sb("/clients", { body: { name: "Pat Client", email: "pat.client@example.test" } });
  assert.equal(client.status, 201, JSON.stringify(client.data));
  const draft = await sb("/invoices", {
    body: { clientId: client.data.client.id, lines: [{ category: "board", description: "December board", quantity: 1, unitCents: 25000 }] },
  });
  assert.equal(draft.status, 201, JSON.stringify(draft.data));
  assert.equal(sent.length, 0, "saving a draft does not email");
  const send = await sb(`/invoices/${draft.data.invoice.id}/send`, { body: {} });
  assert.equal(send.status, 200, JSON.stringify(send.data));
  assert.equal(send.data.delivered, true);
  assert.match(send.data.deliveryNote, /emailed/i);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, "https://api.resend.com/emails");
  assert.deepEqual(sent[0].body.to, ["pat.client@example.test"]);
  assert.match(sent[0].body.subject, /BR-\d{4}/);
  assert.match(sent[0].body.html, /Pay this invoice/);
  assert.match(sent[0].body.html, /\/pay\/[A-Za-z0-9_-]{22}/);
  assert.match(sent[0].body.text, /\/pay\/[A-Za-z0-9_-]{22}/);
  assert.equal(send.data.invoice.status, "open");
  const skipClient = await sb("/clients", { body: { name: "Skip Mail", email: "skip.mail@example.test" } });
  const skipDraft = await sb("/invoices", {
    body: { clientId: skipClient.data.client.id, lines: [{ category: "other", description: "Skip", quantity: 1, unitCents: 5000 }] },
  });
  sent.length = 0;
  const skipped = await sb(`/invoices/${skipDraft.data.invoice.id}/send`, { body: { email: false } });
  assert.equal(skipped.status, 200, JSON.stringify(skipped.data));
  assert.equal(skipped.data.delivered, false);
  assert.equal(sent.length, 0, "email: false does not send mail");
});

test("a client with no email still gets a numbered invoice, and nothing is emailed", async () => {
  enableMail();
  const client = await sb("/clients", { body: { name: "No Mail", email: "" } });
  assert.equal(client.status, 201, JSON.stringify(client.data));
  const draft = await sb("/invoices", {
    body: { clientId: client.data.client.id, lines: [{ category: "vet", description: "Farm call", quantity: 1, unitCents: 8000 }] },
  });
  const send = await sb(`/invoices/${draft.data.invoice.id}/send`, { body: {} });
  assert.equal(send.status, 200, JSON.stringify(send.data));
  assert.equal(send.data.delivered, false);
  assert.match(send.data.deliveryNote, /no email/i);
  assert.equal(sent.length, 0);
  assert.match(send.data.invoice.payToken, /^[A-Za-z0-9_-]{22}$/);
});

test("a successful card payment emails a receipt once", async () => {
  enableMail();
  const client = await sb("/clients", { body: { name: "Receipt Client", email: "receipt.client@example.test" } });
  const draft = await sb("/invoices", {
    body: { clientId: client.data.client.id, lines: [{ category: "training", description: "Training", quantity: 1, unitCents: 12000 }] },
  });
  const send = await sb(`/invoices/${draft.data.invoice.id}/send`, { body: {} });
  assert.equal(send.status, 200, JSON.stringify(send.data));
  sent.length = 0;
  const quote = await fetch(origin + `/api/pay/${send.data.invoice.payToken}/quote`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ paymentMethod: "tok_visa", type: "card" }),
  });
  const quoteBody = await quote.json();
  const paid = await fetch(origin + `/api/pay/${send.data.invoice.payToken}/pay`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      type: "card",
      token: "tok_visa",
      key: "receipt-pay-key-0001",
      ...(quoteBody.cardFeeCents > 0
        ? { acceptedTotalCents: quoteBody.totalCents, acceptedSurchargeCents: quoteBody.cardFeeCents, feeTermsVersion: quoteBody.feeTermsVersion }
        : {}),
    }),
  });
  const paidBody = await paid.json();
  assert.equal(paid.status, 200, JSON.stringify(paidBody));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(sent.length, 1, JSON.stringify(sent.map((row) => row.body.subject)));
  assert.match(sent[0].body.subject, /Receipt/);
  assert.deepEqual(sent[0].body.to, ["receipt.client@example.test"]);
});
