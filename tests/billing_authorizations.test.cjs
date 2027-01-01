const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
const { withFeeAcceptance } = require("./support/feeAccept.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.BILLING_LINK_PAY_LIMIT = "10000";
process.env.FEATURE_BARN_ASSISTANT = "on";
process.env.FEATURE_ANNA_PRICING = "on";
process.env.FEATURE_BANK_LINK = "on";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const owner = "a1111111-1111-4111-8111-111111111111";
const manager = "b2222222-2222-4222-8222-222222222222";
const member = "c3333333-3333-4333-8333-333333333333";
const payer = "d4444444-4444-4444-8444-444444444444";
const stranger = "e5555555-5555-4555-8555-555555555555";

let database, db, server, origin, stable;
const tokens = {};

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, email, name] of [
    [owner, "owner@example.test", "Olive Owner"],
    [manager, "manager@example.test", "Morgan Manager"],
    [member, "member@example.test", "Mel Member"],
    [payer, "payer@example.test", "Pat Payer"],
    [stranger, "stranger@example.test", "Sid Stranger"],
  ]) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [id, email, name.split(" ")[0], name.split(" ")[1]]);
    tokens[id] = auth.createSession({ id, username: email, displayName: name, role: "member", email });
  }
  stable = (await db.query("insert into member_stables(name, owner_id) values ('Fee Barn', $1) returning id", [owner])).rows[0].id;
  await db.query(
    "insert into stable_memberships(stable_id, user_id, display_name, role) values ($1,$2,'Olive Owner','owner'), ($1,$3,'Morgan Manager','manager'), ($1,$4,'Mel Member','member')",
    [stable, owner, manager, member],
  );
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  const setup = await call(owner, "/api/workspace/billing/setup", {
    method: "PUT",
    body: {
      legalName: "Fee Barn LLC",
      businessType: "company",
      email: "office@fee.test",
      statementName: "FEE BARN",
      invoicePrefix: "FB",
      termsDays: 15,
      acceptTerms: true,
      payoutToken: "btok_ok",
      payoutHolder: "Fee Barn LLC",
      passCardFees: true,
    },
  });
  assert.equal(setup.status, 200, JSON.stringify(setup.data));
});

after(async () => {
  for (const token of Object.values(tokens)) auth.destroySession(token);
  delete process.env.FEATURE_BARN_ASSISTANT;
  delete process.env.FEATURE_ANNA_PRICING;
  delete process.env.FEATURE_BANK_LINK;
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(user, path, { method = "GET", body } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: {
      ...(user ? { authorization: "Bearer " + tokens[user] } : {}),
      "content-type": "application/json",
      "x-stayblz-stable": stable,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, data: await response.json().catch(() => null) };
}

let clientId = null;
async function sentInvoice(cents = 10000) {
  if (!clientId) {
    const client = await call(owner, "/api/workspace/billing/clients", { method: "POST", body: { name: "Pat Payer", email: "payer@example.test" } });
    assert.equal(client.status, 201, JSON.stringify(client.data));
    clientId = client.data.client.id;
  }
  const draft = await call(owner, "/api/workspace/billing/invoices", {
    method: "POST",
    body: { clientId, lines: [{ category: "board", description: "Board", quantity: 1, unitCents: cents }] },
  });
  assert.equal(draft.status, 201, JSON.stringify(draft.data));
  const sent = await call(owner, `/api/workspace/billing/invoices/${draft.data.invoice.id}/send`, { method: "POST", body: {} });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  return sent.data.invoice;
}

test("GET /api/billing/consents is signed-in, isolated, and empty when the ledger is missing", async () => {
  assert.equal((await call(null, "/api/billing/consents")).status, 401);
  const empty = await call(payer, "/api/billing/consents");
  assert.equal(empty.status, 200, JSON.stringify(empty.data));
  assert.ok(Array.isArray(empty.data.consents));
  const listed = await call(owner, "/api/billing/consents");
  assert.ok(listed.data.consents.some((row) => row.kind === "merchant_terms"));
  const other = await call(stranger, "/api/billing/consents");
  assert.equal(other.data.consents.some((row) => row.kind === "merchant_terms"), false);

  await db.query("alter table user_billing_consents rename to user_billing_consents_away");
  try {
    const missing = await call(owner, "/api/billing/consents");
    assert.equal(missing.status, 200);
    assert.deepEqual(missing.data, { consents: [] });
  } finally {
    await db.query("alter table if exists user_billing_consents_away rename to user_billing_consents");
  }
});

test("credit-card quotes, acceptance, SQL 3% cap, and platform_fee_cents persistence", async () => {
  const invoice = await sentInvoice(10000);
  const quote = await call(null, `/api/pay/${invoice.payToken}/quote`, { method: "POST", body: { paymentMethod: "tok_visa", type: "card" } });
  assert.equal(quote.status, 200, JSON.stringify(quote.data));
  assert.ok(quote.data.cardFeeCents > 0);
  assert.equal(quote.data.feeTermsVersion, "card-surcharge");
  assert.ok(quote.data.cardFeeCents <= Math.round(10000 * 0.03));

  const refused = await call(null, `/api/pay/${invoice.payToken}/pay`, {
    method: "POST",
    body: { type: "card", token: "tok_visa", key: "auth-pay-missing-01" },
  });
  assert.equal(refused.status, 400);
  assert.equal(refused.data.code, "fee_acceptance_required");

  const body = await withFeeAcceptance((path, options) => call(null, path, options), `/api/pay/${invoice.payToken}/quote`, {
    type: "card",
    token: "tok_visa",
    key: "auth-pay-accept-01",
  });
  const paid = await call(null, `/api/pay/${invoice.payToken}/pay`, { method: "POST", body });
  assert.equal(paid.status, 200, JSON.stringify(paid.data));
  const row = (await db.query("select surcharge_cents, platform_fee_cents, accepted_total_cents, accepted_surcharge_cents, fee_terms_version from billing_payments where invoice_id=$1", [invoice.id])).rows[0];
  assert.equal(Number(row.accepted_surcharge_cents), quote.data.cardFeeCents);
  assert.equal(row.fee_terms_version, "card-surcharge");
  assert.ok(Number(row.platform_fee_cents) > 0, "platform fee is stored even after lockPlatformFee");

  const event = (await db.query("select detail from billing_events where invoice_id=$1 and event='payment.succeeded' order by id desc limit 1", [invoice.id])).rows[0];
  assert.equal(Number(event.detail.surchargeCents), Number(row.surcharge_cents));
  assert.equal(Number(event.detail.platformFeeCents), Number(row.platform_fee_cents));
  const ledger = (await db.query("select detail from billing_ledger where invoice_id=$1 and entry='fee' limit 1", [invoice.id])).rows[0];
  assert.equal(Number(ledger.detail.platformFeeCents), Number(row.platform_fee_cents));
  assert.ok(Number(ledger.detail.processorFeeCents) >= 0);

  const capInvoice = await sentInvoice(10000);
  await assert.rejects(
    () => db.query("select public.billing_pay_start($1, null, 'card', null, '{}'::jsonb, $2, 'cap-key-0001', null, false, null, null, 'test', true)", [capInvoice.id, 10000 + 4000]),
    /invalid_amount/,
  );

  const debit = await sentInvoice(8000);
  const debitQuote = await call(null, `/api/pay/${debit.payToken}/quote`, { method: "POST", body: { paymentMethod: "tok_visa_debit", type: "card" } });
  assert.equal(debitQuote.data.cardFeeCents, 0);
  const debitPaid = await call(null, `/api/pay/${debit.payToken}/pay`, { method: "POST", body: { type: "card", token: "tok_visa_debit", key: "auth-pay-debit-01" } });
  assert.equal(debitPaid.status, 200, JSON.stringify(debitPaid.data));
  const debitRow = (await db.query("select platform_fee_cents, surcharge_cents from billing_payments where invoice_id=$1", [debit.id])).rows[0];
  assert.equal(Number(debitRow.surcharge_cents), 0);
  assert.ok(Number(debitRow.platform_fee_cents) > 0);

  const card = await call(payer, "/api/billing/methods", { method: "POST", body: { type: "card", token: "tok_visa", holderName: "Pat Payer", expMonth: 12, expYear: 2034 } });
  assert.equal(card.status, 201, JSON.stringify(card.data));
  const signed = await sentInvoice(9000);
  const signedQuote = await call(payer, `/api/billing/invoices/${signed.id}/quote`, { method: "POST", body: { methodId: card.data.method.id } });
  assert.equal(signedQuote.status, 200, JSON.stringify(signedQuote.data));
  const keyedQuote = await call(owner, `/api/workspace/billing/invoices/${signed.id}/quote`, { method: "POST", body: { token: "tok_visa", channel: "keyed" } });
  assert.equal(keyedQuote.status, 200, JSON.stringify(keyedQuote.data));
});

test("autopay mandate stores history and revoke keeps the row", async () => {
  const card = await call(payer, "/api/billing/methods", { method: "POST", body: { type: "card", token: "tok_mastercard", holderName: "Pat Payer", expMonth: 12, expYear: 2034 } });
  assert.equal(card.status, 201, JSON.stringify(card.data));
  await sentInvoice(5000);
  const missing = await call(payer, "/api/billing/autopay", { method: "PUT", body: { stableId: stable, methodId: card.data.method.id } });
  assert.equal(missing.status, 400);
  const on = await call(payer, "/api/billing/autopay", {
    method: "PUT",
    body: { stableId: stable, methodId: card.data.method.id, acceptedMandate: true, mandateVersion: "autopay-mandate-v1" },
  });
  assert.equal(on.status, 200, JSON.stringify(on.data));
  const stored = (await db.query("select mandate_version, surcharge_disclosed, revoked_at from billing_autopay where account_id=$1 and stable_id=$2", [payer, stable])).rows[0];
  assert.equal(stored.mandate_version, "autopay-mandate-v1");
  assert.equal(stored.surcharge_disclosed, true);
  assert.equal(stored.revoked_at, null);
  const enabled = (await db.query("select detail from billing_events where event='autopay.enabled' order by id desc limit 1")).rows[0];
  assert.equal(enabled.detail.last4, "4444");

  const off = await call(payer, "/api/billing/autopay/remove", { method: "POST", body: { stableId: stable } });
  assert.equal(off.status, 200);
  const revoked = (await db.query("select revoked_at, revoked_by from billing_autopay where account_id=$1 and stable_id=$2", [payer, stable])).rows[0];
  assert.ok(revoked.revoked_at);
  assert.equal(revoked.revoked_by, payer);
  const consents = await call(payer, "/api/billing/consents");
  assert.ok(consents.data.consents.some((row) => row.kind === "autopay_mandate" && row.revoked === true));
});

test("owner passCardFees toggle is audited, and members cannot approve paid features", async () => {
  const setup = await call(owner, "/api/workspace/billing/setup");
  assert.equal(setup.data.merchant.passCardFees, true);
  const saved = await call(owner, "/api/workspace/billing/setup", {
    method: "PUT",
    body: {
      legalName: "Fee Barn LLC",
      businessType: "company",
      email: "office@fee.test",
      statementName: "FEE BARN",
      invoicePrefix: "FB",
      termsDays: 15,
      acceptTerms: true,
      passCardFees: false,
    },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const again = await call(owner, "/api/workspace/billing/setup");
  assert.equal(again.data.merchant.passCardFees, false);
  const memberWrite = await call(member, "/api/workspace/billing/feature-consents", {
    method: "POST",
    body: { featureKey: "bank_link", accepted: true, termsVersion: "2026-12-17" },
  });
  assert.equal(memberWrite.status, 403);
  const managerWrite = await call(manager, "/api/workspace/billing/feature-consents", {
    method: "POST",
    body: { featureKey: "bank_link", accepted: true, termsVersion: "2026-12-17" },
  });
  assert.equal(managerWrite.status, 201, JSON.stringify(managerWrite.data));
  const revoked = await call(owner, "/api/workspace/billing/feature-consents/bank_link/revoke", { method: "POST", body: {} });
  assert.equal(revoked.status, 200, JSON.stringify(revoked.data));
});

test("Anna read-only chat works before consent; confirm and write chat stay gated; audit snapshots amounts", async () => {
  await db.query("delete from paid_feature_consents where feature_key='barn_assistant'");
  const read = await call(owner, "/api/workspace/billing/assistant/chat", { method: "POST", body: { message: "Who owes me money?" } });
  assert.equal(read.status, 200, JSON.stringify(read.data));
  const howto = await call(owner, "/api/workspace/billing/assistant/chat", { method: "POST", body: { message: "How do I add a client?" } });
  assert.equal(howto.status, 200, JSON.stringify(howto.data));

  await db.query(
    `insert into billing_invoices (issuer, stable_id, kind, status, number, client_id, total_cents, amount_paid_cents, due_on, bill_to)
     values ('stable', $1, 'stable', 'open', 'FB-LATE', (select id from billing_clients where stable_id=$1 limit 1), 25000, 0, '2026-01-01', '{"name":"Pat"}')`,
    [stable],
  );
  const blocked = await call(owner, "/api/workspace/billing/assistant/chat", { method: "POST", body: { message: "Send a reminder to everyone 15+ days late" } });
  assert.equal(blocked.status, 402, JSON.stringify(blocked.data));
  assert.equal(blocked.data.code, "FEATURE_CONSENT_REQUIRED");

  const approved = await call(owner, "/api/workspace/billing/feature-consents", {
    method: "POST",
    body: { featureKey: "barn_assistant", accepted: true, termsVersion: "2026-12-17" },
  });
  assert.equal(approved.status, 201, JSON.stringify(approved.data));
  const carded = await call(owner, "/api/workspace/billing/assistant/chat", { method: "POST", body: { message: "Send a reminder to everyone 15+ days late" } });
  assert.equal(carded.status, 200, JSON.stringify(carded.data));
  assert.equal(carded.data.pendingAction.kind, "send_reminders");
  const confirmed = await call(owner, `/api/workspace/billing/assistant/actions/${carded.data.pendingAction.id}/confirm`, { method: "POST", body: {} });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));
  const audit = (await db.query("select detail from barn_assistant_audit where kind='action.confirmed' order by created_at desc limit 1")).rows[0];
  assert.equal(audit.detail.kind, "send_reminders");
  assert.ok(Array.isArray(audit.detail.recipients));
  assert.ok(Array.isArray(audit.detail.invoiceIds));
  const consents = await call(owner, "/api/billing/consents");
  assert.ok(consents.data.consents.some((row) => row.kind === "anna_action"));
});
