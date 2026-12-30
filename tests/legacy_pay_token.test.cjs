// Short share links for invoices that still have a previously shared 64-character token.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.BILLING_LINK_PAY_LIMIT = "10000";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const ben = "b2222222-2222-4222-8222-222222222222";
const other = "e5555555-5555-4555-8555-555555555555";
const tokens = new Map();
let db, database, server, origin, stable, otherStable;
const key = () => randomUUID().replace(/-/g, "");
const FACEBOOK = "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)";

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
  const created = await call("/api/workspaces", { body: { name: "Alias Barn" } });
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
  const otherCreated = await call("/api/workspaces", { user: other, body: { name: "Other Barn" } });
  assert.equal(otherCreated.status, 201, JSON.stringify(otherCreated.data));
  otherStable = otherCreated.data.stable.id;
});

after(async () => {
  for (const token of tokens.values()) auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { body, method, user } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: {
      Authorization: "Bearer " + tokens.get(user ?? ben),
      "Content-Type": "application/json",
      "X-Stayblz-Stable": user === other ? otherStable : stable,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    redirect: "manual",
  });
  const textBody = await response.text();
  let data = null;
  try {
    data = JSON.parse(textBody);
  } catch {
    data = textBody;
  }
  return { status: response.status, data, headers: response.headers, text: textBody };
}
const sb = (path, opts = {}) => call("/api/workspace/billing" + path, opts);

async function guest(path, headers = {}) {
  const response = await fetch(origin + path, { headers, redirect: "manual" });
  const text = await response.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: response.status, data, headers: response.headers, text };
}

let clientSeq = 0;
async function sentInvoice() {
  clientSeq += 1;
  const client = await sb("/clients", { body: { name: "Pat Client", email: `pat.alias.${clientSeq}@example.test` } });
  assert.equal(client.status, 201, JSON.stringify(client.data));
  const draft = await sb("/invoices", {
    body: {
      clientId: client.data.client.id,
      dueOn: "2026-12-29",
      lines: [{ category: "training", description: "Day rate", quantity: 1, unitCents: 12500 }],
    },
  });
  assert.equal(draft.status, 201, JSON.stringify(draft.data));
  const send = await sb(`/invoices/${draft.data.invoice.id}/send`, { body: { email: false } });
  assert.equal(send.status, 200, JSON.stringify(send.data));
  return send.data.invoice;
}

async function legacyInvoice() {
  const invoice = await sentInvoice();
  const legacy = randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "");
  await db.query("update billing_invoices set pay_token=$1, pay_token_legacy=null where id=$2", [legacy, invoice.id]);
  return { invoice, legacy };
}

test("opening a legacy invoice hands out a stable short link and keeps the old link working", async () => {
  const { invoice, legacy } = await legacyInvoice();
  const before = await db.query("select updated_at, pay_token from billing_invoices where id=$1", [invoice.id]);
  const viewed = await sb(`/invoices/${invoice.id}`);
  assert.equal(viewed.status, 200, JSON.stringify(viewed.data));
  assert.match(viewed.data.invoice.payToken, /^[A-Za-z0-9_-]{22}$/);
  const short = viewed.data.invoice.payToken;
  const stored = await db.query("select pay_token, pay_token_legacy, updated_at from billing_invoices where id=$1", [invoice.id]);
  assert.equal(stored.rows[0].pay_token, short);
  assert.equal(stored.rows[0].pay_token_legacy, legacy);
  assert.equal(String(stored.rows[0].updated_at), String(before.rows[0].updated_at));

  const again = await sb(`/invoices/${invoice.id}`);
  assert.equal(again.data.invoice.payToken, short);

  for (const token of [short, legacy]) {
    const view = await guest(`/api/pay/${token}`);
    assert.equal(view.status, 200, token);
    assert.equal(view.data.invoice.number, invoice.number);
    const preview = await guest(`/api/pay/${token}/preview`);
    assert.equal(preview.status, 200, token);
    assert.equal(preview.data.barnName, "Bishop Racing LLC");
    const crawler = await guest(`/api/share/pay/${token}`, { "user-agent": FACEBOOK });
    assert.equal(crawler.status, 200, token);
  }
});

test("paying with the short link locks the invoice so the legacy link cannot pay it again", async () => {
  const { invoice, legacy } = await legacyInvoice();
  const viewed = await sb(`/invoices/${invoice.id}`);
  const short = viewed.data.invoice.payToken;
  const quote = await fetch(origin + `/api/pay/${short}/quote`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ paymentMethod: "tok_visa", type: "card" }),
  });
  const quoteBody = await quote.json();
  const paid = await fetch(origin + `/api/pay/${short}/pay`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      type: "card",
      token: "tok_visa",
      key: key(),
      ...(quoteBody.cardFeeCents > 0
        ? { acceptedTotalCents: quoteBody.totalCents, acceptedSurchargeCents: quoteBody.cardFeeCents, feeTermsVersion: quoteBody.feeTermsVersion }
        : {}),
    }),
  });
  const paidBody = await paid.json();
  assert.equal(paid.status, 200, JSON.stringify(paidBody));
  const again = await fetch(origin + `/api/pay/${legacy}/pay`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "card", token: "tok_visa", key: key() }),
  });
  assert.equal(again.status, 409);
  const receipt = await guest(`/api/pay/${legacy}`);
  assert.equal(receipt.status, 200);
  assert.equal(receipt.data.invoice.status, "paid");
});

test("Replace pay link revokes both the short alias and the legacy token", async () => {
  const { invoice, legacy } = await legacyInvoice();
  const viewed = await sb(`/invoices/${invoice.id}`);
  const short = viewed.data.invoice.payToken;
  const fresh = await sb(`/invoices/${invoice.id}/link`, { body: {} });
  assert.equal(fresh.status, 200, JSON.stringify(fresh.data));
  assert.match(fresh.data.payToken, /^[A-Za-z0-9_-]{22}$/);
  assert.notEqual(fresh.data.payToken, short);
  assert.equal((await guest(`/api/pay/${short}`)).status, 404);
  assert.equal((await guest(`/api/pay/${legacy}`)).status, 404);
  assert.equal((await guest(`/api/pay/${fresh.data.payToken}`)).status, 200);
  const stored = await db.query("select pay_token, pay_token_legacy from billing_invoices where id=$1", [invoice.id]);
  assert.equal(stored.rows[0].pay_token, fresh.data.payToken);
  assert.equal(stored.rows[0].pay_token_legacy, null);
});

test("another barn cannot read or replace this invoice pay link", async () => {
  const { invoice } = await legacyInvoice();
  const peeked = await sb(`/invoices/${invoice.id}`, { user: other });
  assert.equal(peeked.status, 404);
  const replaced = await sb(`/invoices/${invoice.id}/link`, { user: other, body: {} });
  assert.equal(replaced.status, 409);
});

test("cancelling an invoice stops both the short alias and the legacy token", async () => {
  const { invoice, legacy } = await legacyInvoice();
  const viewed = await sb(`/invoices/${invoice.id}`);
  const short = viewed.data.invoice.payToken;
  const cancelled = await sb(`/invoices/${invoice.id}/void`, { body: {} });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.data));
  assert.equal((await guest(`/api/pay/${short}`)).status, 404);
  assert.equal((await guest(`/api/pay/${legacy}`)).status, 404);
});
