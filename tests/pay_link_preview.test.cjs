// Short pay links, legacy 64-character links, and crawler previews. Real SQL (PGlite) through the real API.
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
const { isPayToken, newPayToken } = require("../dist/lib/billing/payToken");
const { payShareHtml, payShareTitle } = require("../dist/lib/payShare");

const ben = "b2222222-2222-4222-8222-222222222222";
const cat = "c3333333-3333-4333-8333-333333333333";
const dan = "d4444444-4444-4444-8444-444444444444";
const tokens = new Map();
let db, database, server, origin, stable;
const key = () => randomUUID().replace(/-/g, "");

const FACEBOOK = "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)";
const WHATSAPP = "WhatsApp/2.23.20.0";
const IMESSAGE = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_11_1) AppleWebKit/601.2.4 (KHTML, like Gecko) Version/9.0.1 Safari/601.2.4 facebookexternalhit/1.1 Facebot Twitterbot/1.0";
const CHROME =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id,email) values($1,$2),($3,$4),($5,$6)", [ben, "ben@example.test", cat, "cat@example.test", dan, "dan@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [ben, "ben@example.test", "Ben", "Bishop"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [cat, "cat@example.test", "Cat", "Carter"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [dan, "dan@example.test", "Dan", "Diaz"]);
  tokens.set(ben, auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" }));
  tokens.set(cat, auth.createSession({ id: cat, username: "cat@example.test", displayName: "Cat Carter", role: "member", email: "cat@example.test" }));
  tokens.set(dan, auth.createSession({ id: dan, username: "dan@example.test", displayName: "Dan Diaz", role: "member", email: "dan@example.test" }));
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  const created = await call("/api/workspaces", { body: { name: "Preview Barn" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  stable = created.data.stable.id;
  await db.query("insert into stable_memberships(stable_id,user_id,display_name,role) values($1,$2,'Cat Carter','manager'),($1,$3,'Dan Diaz','member')", [stable, cat, dan]);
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
  for (const token of tokens.values()) auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { body, method, headers, user } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: {
      Authorization: "Bearer " + tokens.get(user ?? ben),
      "Content-Type": "application/json",
      "X-Stayblz-Stable": stable,
      ...headers,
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
  const client = await sb("/clients", { body: { name: "Pat Client", email: `pat.preview.${clientSeq}@example.test` } });
  assert.equal(client.status, 201, JSON.stringify(client.data));
  const draft = await sb("/invoices", {
    body: { clientId: client.data.client.id, lines: [{ category: "training", description: "Day rate", quantity: 1, unitCents: 12500 }] },
  });
  assert.equal(draft.status, 201, JSON.stringify(draft.data));
  const send = await sb(`/invoices/${draft.data.invoice.id}/send`, { body: { email: false } });
  assert.equal(send.status, 200, JSON.stringify(send.data));
  return send.data.invoice;
}

test("new pay tokens are 22 base64url characters and keep 128 bits of randomness", () => {
  const token = newPayToken();
  assert.equal(token.length, 22);
  assert.match(token, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(isPayToken(token), true);
  assert.equal(isPayToken("a".repeat(64)), true);
  assert.equal(isPayToken("not-a-token"), false);
  assert.equal(payShareTitle("Bishop Racing LLC"), "Invoice from Bishop Racing LLC");
  const html = payShareHtml({ token, barnName: "Bishop Racing LLC" });
  assert.match(html, /property="og:title" content="Invoice from Bishop Racing LLC"/);
  assert.match(html, /property="og:image" content="https:\/\/stayblz-app.com\/images\/og-pay.png"/);
  assert.match(html, /name="robots" content="noindex, nofollow"/);
  assert.doesNotMatch(html, /Pat Client|12500|\$125/);
});

test("a newly sent invoice uses the short pay link, and the preview is the invoice card", async () => {
  const invoice = await sentInvoice();
  assert.match(invoice.payToken, /^[A-Za-z0-9_-]{22}$/);
  const view = await guest(`/api/pay/${invoice.payToken}`);
  assert.equal(view.status, 200);
  assert.equal(view.data.invoice.from.name, "Bishop Racing LLC");
  const preview = await guest(`/api/pay/${invoice.payToken}/preview`);
  assert.equal(preview.status, 200);
  assert.deepEqual(preview.data, {
    barnName: "Bishop Racing LLC",
    invoiceNumber: invoice.number,
    amountDueCents: 12500,
    dueOn: String(invoice.dueOn).slice(0, 10),
    status: "open",
    message: "Thank you for your business.",
  });
  assert.equal(preview.headers.get("x-robots-tag"), "noindex");
  assert.equal(JSON.stringify(preview.data).includes("Pat Client"), false);
  assert.equal(JSON.stringify(preview.data).includes("pat.preview"), false);
  assert.equal(JSON.stringify(preview.data).includes("Day rate"), false);
});

test("an existing 64-character pay link still opens and still previews", async () => {
  const invoice = await sentInvoice();
  const legacy = "ab".repeat(32);
  await db.query("update billing_invoices set pay_token=$1 where id=$2", [legacy, invoice.id]);
  const view = await guest(`/api/pay/${legacy}`);
  assert.equal(view.status, 200);
  assert.equal(view.data.invoice.number, invoice.number);
  const preview = await guest(`/api/pay/${legacy}/preview`);
  assert.equal(preview.status, 200);
  assert.equal(preview.data.barnName, "Bishop Racing LLC");
  assert.equal(preview.data.invoiceNumber, invoice.number);
  assert.equal(preview.data.amountDueCents, 12500);
  assert.equal((await guest(`/api/pay/${invoice.payToken}`)).status, 404, "the replaced short token stops working");
});

test("crawler user agents get Open Graph HTML, and people are sent to the pay page", async () => {
  const invoice = await sentInvoice();
  for (const ua of [FACEBOOK, WHATSAPP, IMESSAGE, "Applebot/0.1"]) {
    const crawler = await guest(`/api/share/pay/${invoice.payToken}`, { "user-agent": ua });
    assert.equal(crawler.status, 200, ua);
    assert.match(String(crawler.headers.get("content-type")), /text\/html/);
    assert.match(crawler.text, /property="og:title" content="Invoice from Bishop Racing LLC"/);
    assert.match(crawler.text, /property="og:image" content="https:\/\/stayblz-app.com\/images\/og-pay.png"/);
    assert.match(crawler.text, /name="robots" content="noindex, nofollow"/);
    assert.equal(crawler.headers.get("x-robots-tag"), "noindex, nofollow");
    assert.doesNotMatch(crawler.text, /Pat Client|Day rate|12500|\$125/);
  }
  const person = await guest(`/api/share/pay/${invoice.payToken}`, { "user-agent": CHROME });
  assert.equal(person.status, 302);
  assert.match(person.headers.get("location") ?? "", new RegExp(`/pay/${invoice.payToken}$`));
});

test("preview and crawler fetches do not change the invoice or write events", async () => {
  const invoice = await sentInvoice();
  const before = await db.query("select status, amount_paid_cents, updated_at, pay_token from billing_invoices where id=$1", [invoice.id]);
  const eventsBefore = await db.query("select count(*)::int as n from billing_events where invoice_id=$1", [invoice.id]);
  await guest(`/api/pay/${invoice.payToken}/preview`, { "user-agent": FACEBOOK });
  await guest(`/api/share/pay/${invoice.payToken}`, { "user-agent": WHATSAPP });
  await guest(`/api/share/pay/${invoice.payToken}`, { "user-agent": IMESSAGE });
  const after = await db.query("select status, amount_paid_cents, updated_at, pay_token from billing_invoices where id=$1", [invoice.id]);
  const eventsAfter = await db.query("select count(*)::int as n from billing_events where invoice_id=$1", [invoice.id]);
  assert.deepEqual(after.rows[0], before.rows[0]);
  assert.equal(eventsAfter.rows[0].n, eventsBefore.rows[0].n);
});

test("Save and send issues a short token after the migration, while SQL send still writes a 64-character token", async () => {
  const invoice = await sentInvoice();
  assert.match(invoice.payToken, /^[A-Za-z0-9_-]{22}$/);
  const client = await sb("/clients", { body: { name: "Sql Send", email: "sql.send@example.test" } });
  const draft = await sb("/invoices", {
    body: { clientId: client.data.client.id, lines: [{ category: "other", description: "SQL send", quantity: 1, unitCents: 4000 }] },
  });
  const sql = await db.query("select public.billing_invoice_send($1::uuid, $2::uuid, $3::uuid) as sent", [stable, draft.data.invoice.id, ben]);
  const sent = sql.rows[0].sent;
  const payload = typeof sent === "string" ? JSON.parse(sent) : sent;
  assert.match(payload.invoice.payToken, /^[0-9a-f]{64}$/, "the migration itself still writes a token the current API accepts");
  assert.equal((await guest(`/api/pay/${payload.invoice.payToken}`)).status, 200);
});

test("a new pay link is short, and the previous token stops working", async () => {
  const invoice = await sentInvoice();
  const fresh = await sb(`/invoices/${invoice.id}/link`, { body: {} });
  assert.equal(fresh.status, 200, JSON.stringify(fresh.data));
  assert.match(fresh.data.payToken, /^[A-Za-z0-9_-]{22}$/);
  assert.equal((await guest(`/api/pay/${invoice.payToken}`)).status, 404);
  assert.equal((await guest(`/api/pay/${fresh.data.payToken}`)).status, 200);
});

test("preview amountDueCents is the remaining balance, and a paid invoice reports paid", async () => {
  const invoice = await sentInvoice();
  const part = await sb(`/invoices/${invoice.id}/payments`, {
    body: { channel: "offline", offlineKind: "cash", amountCents: 2500, key: key() },
  });
  assert.equal(part.status, 200, JSON.stringify(part.data));
  const partial = await guest(`/api/pay/${invoice.payToken}/preview`);
  assert.equal(partial.status, 200);
  assert.equal(partial.data.amountDueCents, 10000);
  assert.equal(partial.data.status, "open");
  const rest = await sb(`/invoices/${invoice.id}/payments`, {
    body: { channel: "offline", offlineKind: "cash", amountCents: 10000, key: key() },
  });
  assert.equal(rest.status, 200, JSON.stringify(rest.data));
  const paid = await guest(`/api/pay/${invoice.payToken}/preview`);
  assert.equal(paid.status, 200);
  assert.equal(paid.data.status, "paid");
  assert.equal(paid.data.amountDueCents, 0);
  assert.equal(JSON.stringify(paid.data).includes("Pat Client"), false);
});

test("a cancelled invoice pay link no longer previews, because voiding clears the token", async () => {
  const invoice = await sentInvoice();
  const voided = await sb(`/invoices/${invoice.id}/void`, { body: {} });
  assert.equal(voided.status, 200, JSON.stringify(voided.data));
  assert.equal(voided.data.invoice.status, "void");
  assert.equal((await guest(`/api/pay/${invoice.payToken}/preview`)).status, 404);
});

test("editing a sent invoice keeps the pay link, and the preview shows the new balance and due date", async () => {
  const invoice = await sentInvoice();
  const edited = await sb(`/invoices/${invoice.id}`, {
    method: "PUT",
    body: {
      confirm: true,
      updatedAt: invoice.updatedAt,
      lines: [{ category: "training", description: "Day rate", quantity: 1, unitCents: 18000 }],
      dueOn: "2027-01-15",
      memo: "Corrected day rate",
    },
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  assert.equal(edited.data.invoice.payToken, invoice.payToken);
  const preview = await guest(`/api/pay/${invoice.payToken}/preview`);
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  assert.equal(preview.data.invoiceNumber, invoice.number);
  assert.equal(preview.data.amountDueCents, 18000);
  assert.equal(preview.data.dueOn, "2027-01-15");
  assert.equal(preview.data.status, "open");
  assert.equal(JSON.stringify(preview.data).includes("Pat Client"), false);
  assert.equal(JSON.stringify(preview.data).includes("Corrected day rate"), false);
  assert.equal(JSON.stringify(preview.data).includes("Day rate"), false);
});

test("owners and managers can set the preview message; empty hides it", async () => {
  const setup = await sb("/setup");
  assert.equal(setup.status, 200, JSON.stringify(setup.data));
  assert.equal(setup.data.payPreviewMessage, "Thank you for your business.");
  const invoice = await sentInvoice();
  const saved = await sb("/setup", { method: "PATCH", user: cat, body: { payPreviewMessage: "See you at the barn." } });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.payPreviewMessage, "See you at the barn.");
  const custom = await guest(`/api/pay/${invoice.payToken}/preview`);
  assert.equal(custom.data.message, "See you at the barn.");
  const hidden = await sb("/setup", { method: "PATCH", body: { payPreviewMessage: "" } });
  assert.equal(hidden.status, 200, JSON.stringify(hidden.data));
  const blank = await guest(`/api/pay/${invoice.payToken}/preview`);
  assert.equal(blank.data.message, "");
  const tooLong = await sb("/setup", { method: "PATCH", body: { payPreviewMessage: "x".repeat(81) } });
  assert.equal(tooLong.status, 400);
  const multiline = await sb("/setup", { method: "PATCH", body: { payPreviewMessage: "Thanks\nfor paying" } });
  assert.equal(multiline.status, 400);
  assert.equal((await sb("/setup", { method: "PATCH", user: dan, body: { payPreviewMessage: "Nope" } })).status, 403);
  assert.equal((await sb("/setup", { method: "PUT", user: cat, body: { legalName: "X", businessType: "company", statementName: "X", invoicePrefix: "XX" } })).status, 403);
  const ownerPut = await sb("/setup", {
    method: "PUT",
    body: {
      legalName: "Bishop Racing LLC",
      businessType: "company",
      email: "office@bishop.test",
      statementName: "BISHOP RACING",
      invoicePrefix: "BR",
      termsDays: 15,
      payPreviewMessage: "Thank you for your business.",
    },
  });
  assert.equal(ownerPut.status, 200, JSON.stringify(ownerPut.data));
  const restored = await guest(`/api/pay/${invoice.payToken}/preview`);
  assert.equal(restored.data.message, "Thank you for your business.");
});
