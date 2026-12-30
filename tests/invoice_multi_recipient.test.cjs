// Multi-recipient invoice email and reminders. Real SQL (PGlite). Resend is stubbed.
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
  const created = await call("/api/workspaces", { body: { name: "Multi Barn" } });
  stable = created.data.stable.id;
  const otherCreated = await call("/api/workspaces", { who: other, body: { name: "Other Barn" } });
  otherStable = otherCreated.data.stable.id;
  const setup = await sb("/setup", {
    method: "PUT",
    body: {
      legalName: "Multi Barn LLC",
      businessType: "company",
      email: "office@multi.test",
      statementName: "MULTI BARN",
      invoicePrefix: "MB",
      termsDays: 15,
      acceptTerms: true,
      payoutToken: "btok_ok",
      payoutHolder: "Multi Barn LLC",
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

async function call(path, { body, method, who, barn } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: {
      Authorization: "Bearer " + tokens.get(who ?? ben),
      "Content-Type": "application/json",
      "X-Stayblz-Stable": barn ?? stable,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: await response.json() };
}
const sb = (path, opts = {}) => call("/api/workspace/billing" + path, opts);

function enableMail() {
  process.env.EMAIL_PROVIDER = "resend";
  process.env.RESEND_API_KEY = "re_test_not_a_real_key";
  process.env.EMAIL_FROM = "Stayblz <no-reply@stayblz-app.com>";
  process.env.TRANSACTIONAL_EMAIL_LIVE = "on";
  sent.length = 0;
  mail.useTransactionalEmailFetch(async (_url, init) => {
    sent.push({ body: JSON.parse(String(init.body)) });
    return { ok: true, status: 200, json: async () => ({ id: "email_1" }) };
  });
}

let invoiceSeq = 0;
async function openInvoice() {
  invoiceSeq += 1;
  const email = `co.owner.${invoiceSeq}@example.test`;
  const client = await sb("/clients", { body: { name: "Co Owner " + invoiceSeq, email, phone: "3035550100" } });
  assert.equal(client.status, 201, JSON.stringify(client.data));
  const draft = await sb("/invoices", {
    body: { clientId: client.data.client.id, lines: [{ category: "board", description: "Board", quantity: 1, unitCents: 15000 }] },
  });
  const sentInvoice = await sb(`/invoices/${draft.data.invoice.id}/send`, { body: { email: false } });
  assert.equal(sentInvoice.status, 200, JSON.stringify(sentInvoice.data));
  return { ...sentInvoice.data.invoice, clientEmail: email };
}

test("GET invoice exposes the multi-recipient capability and prefills the client email", async () => {
  const invoice = await openInvoice();
  const read = await sb(`/invoices/${invoice.id}`);
  assert.equal(read.status, 200, JSON.stringify(read.data));
  assert.equal(read.data.invoice.emailActions.multiRecipientSend, true);
  assert.equal(read.data.invoice.emailActions.maxRecipients, 5);
  assert.equal(read.data.invoice.emailActions.extraSms, false);
  assert.match(read.data.invoice.emailActions.extraSmsReason, /saved phone/i);
  assert.equal(read.data.invoice.emailActions.prefilledEmail, invoice.clientEmail);
  const setup = await sb("/setup");
  assert.equal(setup.data.invoiceMultiRecipientSend, true);
});

test("an invoice can be emailed to the client and a bookkeeper as separate messages with the same pay link", async () => {
  enableMail();
  const invoice = await openInvoice();
  const unconfirmed = await sb(`/invoices/${invoice.id}/email`, {
    body: { recipients: [invoice.clientEmail, "bookkeeper@example.test"] },
  });
  assert.equal(unconfirmed.status, 400);
  assert.equal(unconfirmed.data.code, "confirm_required");
  const emailed = await sb(`/invoices/${invoice.id}/email`, {
    body: { confirm: true, recipients: [invoice.clientEmail, "Bookkeeper@example.test", "bookkeeper@example.test"] },
  });
  assert.equal(emailed.status, 200, JSON.stringify(emailed.data));
  assert.equal(emailed.data.results.length, 2);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent.map((row) => row.body.to).sort(), [["bookkeeper@example.test"], [invoice.clientEmail]]);
  assert.equal(sent[0].body.to.length, 1);
  assert.match(sent[0].body.html, new RegExp("/pay/" + invoice.payToken));
  assert.match(sent[1].body.html, new RegExp("/pay/" + invoice.payToken));
  const read = await sb(`/invoices/${invoice.id}`);
  assert.deepEqual(read.data.invoice.emailActions.extraRecipients, ["bookkeeper@example.test"]);
  assert.ok(read.data.invoice.mailActivity.some((row) => row.event === "invoice.emailed"));
  const otherBarn = await sb(`/invoices/${invoice.id}/email`, { who: other, barn: otherStable, body: { confirm: true, recipients: ["bookkeeper@example.test"] } });
  assert.equal(otherBarn.status, 404);
});

test("a retry does not resend to addresses that already received the invoice", async () => {
  enableMail();
  const invoice = await openInvoice();
  let failOnce = true;
  mail.useTransactionalEmailFetch(async (_url, init) => {
    const body = JSON.parse(String(init.body));
    sent.push({ body });
    if (failOnce && body.to[0] === "bookkeeper@example.test") {
      failOnce = false;
      return { ok: false, status: 500, json: async () => ({}) };
    }
    return { ok: true, status: 200, json: async () => ({ id: "email_1" }) };
  });
  const first = await sb(`/invoices/${invoice.id}/email`, {
    body: { confirm: true, recipients: [invoice.clientEmail, "bookkeeper@example.test"] },
  });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.delivered, false);
  assert.equal(sent.length, 2);
  sent.length = 0;
  const retry = await sb(`/invoices/${invoice.id}/email`, {
    body: { confirm: true, recipients: [invoice.clientEmail, "bookkeeper@example.test"] },
  });
  assert.equal(retry.status, 200, JSON.stringify(retry.data));
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].body.to, ["bookkeeper@example.test"]);
  assert.equal(retry.data.results.find((row) => row.email === invoice.clientEmail).skipped, true);
});

test("a later manual reminder prefills remembered extras, and more than 5 recipients is refused", async () => {
  enableMail();
  const invoice = await openInvoice();
  const emailed = await sb(`/invoices/${invoice.id}/email`, {
    body: { confirm: true, recipients: [invoice.clientEmail, "bookkeeper@example.test"] },
  });
  assert.equal(emailed.status, 200, JSON.stringify(emailed.data));
  sent.length = 0;
  const reminded = await sb(`/invoices/${invoice.id}/remind`, {
    body: { confirm: true, recipients: [invoice.clientEmail, "bookkeeper@example.test"] },
  });
  assert.equal(reminded.status, 200, JSON.stringify(reminded.data));
  assert.equal(sent.length, 2);
  const tooMany = await sb(`/invoices/${invoice.id}/remind`, {
    body: {
      confirm: true,
      recipients: [
        invoice.clientEmail,
        "bookkeeper@example.test",
        "partner@example.test",
        "cpa@example.test",
        "assistant@example.test",
        "extra@example.test",
      ],
    },
  });
  assert.equal(tooMany.status, 400);
  assert.equal(tooMany.data.code, "too_many_recipients");
});

test("extra SMS numbers are refused, and a single-recipient request still works", async () => {
  enableMail();
  const invoice = await openInvoice();
  const sms = await sb(`/invoices/${invoice.id}/email`, {
    body: { confirm: true, recipients: [invoice.clientEmail], phones: ["3035550199"] },
  });
  assert.equal(sms.status, 400);
  assert.equal(sms.data.code, "sms_extra_not_allowed");
  const single = await sb(`/invoices/${invoice.id}/email`, { body: { confirm: true } });
  assert.equal(single.status, 200, JSON.stringify(single.data));
  assert.equal(single.data.delivered, true);
  assert.equal(single.data.results, undefined);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].body.to, [invoice.clientEmail]);
});
