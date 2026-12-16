const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
delete process.env.FEATURE_NOMINATION_MAIL;
delete process.env.POSTGRID_CHECK_RATE;
delete process.env.POSTGRID_PAGE_RATE;

const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { nominationMailOn } = require("../dist/lib/features");
const mail = require("../dist/lib/nominationMail");

const owner = "a1111111-1111-4111-8111-111111111111";
const stranger = "b2222222-2222-4222-8222-222222222222";
const colt = "11111111-1111-4111-8111-111111111111";
const race = "44444444-4444-4444-8444-444444444444";
const payee = "55555555-5555-4555-8555-555555555555";
const deadline = "88888888-8888-4888-8888-888888888888";
const doc = "99999999-9999-4999-8999-999999999999";
const form = "12121212-1212-4121-8121-121212121212";

let database;
let server;
let origin;
let ownerToken;
let strangerToken;
const charges = [];
const refunds = [];

function session(id, email) {
  return auth.createSession({ id, username: email, displayName: email, role: "member", email });
}

async function call(path, token, body) {
  const response = await fetch(origin + path, {
    method: "POST",
    headers: { ...(token ? { Authorization: "Bearer " + token } : {}), "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

before(async () => {
  database = await installDatabase(supabase);
  for (const [id, email] of [[owner, "owner@example.test"], [stranger, "stranger@example.test"]]) {
    await database.db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
    await database.db.query("select public.ensure_account($1)", [id]);
  }
  await database.db.query(
    `insert into owner_horses (id, owner_id, name, breed, sex, foaled_year) values ($1, $2, 'Fast Colt', 'Quarter Horse', 'colt', 2024)`,
    [colt, owner],
  );
  await database.db.query(
    `insert into nomination_payees (id, name, payable_to, address_line1, city, state, zip, status)
     values ($1, 'Los Alamitos', 'Los Alamitos Quarter Horse Racing Association', '4961 Katella Ave', 'Cypress', 'CA', '90630', 'verified')`,
    [payee],
  );
  await database.db.query(
    `insert into nomination_races (id, name, year, payee_id, status, source_kind) values ($1, 'Two Year Old', 2026, $2, 'published', 'official')`,
    [race, payee],
  );
  await database.db.query(
    `insert into nomination_deadlines (id, race_id, kind, label, due_on, amount_cents, verification, status)
     values ($1, $2, 'original_nomination', 'Original nomination', '2026-03-01', 25000, 'verified', 'published')`,
    [deadline, race],
  );
  await database.db.query(
    `insert into nomination_documents (id, race_id, title, kind, storage_path, content_type, byte_size, sha256, verified_by, verified_at)
     values ($1, $2, 'Official form', 'nomination_form', 'forms/acro.pdf', 'application/pdf', 10, $3, $4, now())`,
    [doc, race, "ab".repeat(32), owner],
  );
  await database.db.query(
    `insert into nomination_filled_forms (id, account_id, horse_id, race_id, document_id, deadline_id, strategy, signed_at)
     values ($1, $2, $3, $4, $5, $6, 'sheet', now())`,
    [form, owner, colt, race, doc, deadline],
  );
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  ownerToken = session(owner, "owner@example.test");
  strangerToken = session(stranger, "stranger@example.test");
  mail.useNominationMailCharger({
    async charge(input) {
      charges.push(input);
      return { id: "ch_" + charges.length };
    },
    async refund(chargeId, reason) {
      refunds.push({ chargeId, reason });
      return { id: "re_" + refunds.length };
    },
  });
  mail.usePostGrid({
    async send() {
      return { id: "cheque_1", status: "ready", costCents: null, sent: true };
    },
  });
});

after(async () => {
  mail.useNominationMailCharger(null);
  mail.usePostGrid(null);
  delete process.env.FEATURE_NOMINATION_MAIL;
  delete process.env.POSTGRID_CHECK_RATE;
  delete process.env.POSTGRID_PAGE_RATE;
  auth.destroySession(ownerToken);
  auth.destroySession(strangerToken);
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

test("postage is the check plus each extra page, and the $9 fee sits on top", () => {
  const one = mail.mailingQuote({ nominationAmountCents: 25000, pages: 1 });
  assert.deepEqual(
    { nominationAmount: one.nominationAmount, mailingCost: one.mailingCost, fee: one.fee, total: one.total },
    { nominationAmount: 250, mailingCost: 1.18, fee: 9, total: 260.18 },
  );
  const three = mail.mailingQuote({ nominationAmountCents: 25000, pages: 3 });
  assert.equal(three.mailingCostCents, 118 + 42);
  assert.equal(three.totalCents, 25000 + 118 + 42 + 900);
  const priced = mail.mailingQuote({ nominationAmountCents: 10000, pages: 4, postgridCostCents: 250 });
  assert.equal(priced.mailingCost, 2.5);
  assert.equal(priced.fee, 9);
  assert.equal(priced.total, 100 + 2.5 + 9);
  process.env.POSTGRID_CHECK_RATE = "2";
  process.env.POSTGRID_PAGE_RATE = "0.50";
  assert.equal(mail.mailingQuote({ nominationAmountCents: 0, pages: 3 }).mailingCostCents, 200 + 100);
  delete process.env.POSTGRID_CHECK_RATE;
  delete process.env.POSTGRID_PAGE_RATE;
  assert.equal(mail.mailingQuote({ nominationAmountCents: 0, pages: 1 }).mailingCostCents, 118);
});

test("mailing stays hidden until the flag is exactly on, and the card is not charged without the final-payment acknowledgement", async () => {
  assert.equal(nominationMailOn(), false);
  assert.equal((await call("/api/nominations/mail/quote", ownerToken, { filledFormId: form, pages: 1 })).status, 404);
  process.env.FEATURE_NOMINATION_MAIL = "ON";
  assert.equal(nominationMailOn(), false);
  process.env.FEATURE_NOMINATION_MAIL = "on";

  const quote = await call("/api/nominations/mail/quote", ownerToken, { filledFormId: form, pages: 2 });
  assert.equal(quote.status, 200);
  assert.deepEqual(quote.data, { nominationAmount: 250, mailingCost: 1.39, fee: 9, total: 260.39 });
  assert.equal((await call("/api/nominations/mail/quote", strangerToken, { filledFormId: form, pages: 1 })).status, 404);

  const missing = await call("/api/nominations/mail", ownerToken, { filledFormId: form, pages: 1 });
  assert.equal(missing.status, 400);
  assert.equal(missing.data.code, "acknowledgement_required");
  assert.equal(charges.length, 0);

  mail.usePostGrid({
    async price() {
      return 250;
    },
    async send() {
      return { id: "cheque_priced", status: "ready", costCents: 250, sent: true };
    },
  });
  const mailed = await call("/api/nominations/mail", ownerToken, {
    filledFormId: form,
    pages: 3,
    acknowledgedFinalAt: "2026-12-16T18:00:00.000Z",
  });
  assert.equal(mailed.status, 201, JSON.stringify(mailed.data));
  assert.equal(mailed.data.mailing.mailingCost, 2.5);
  assert.equal(mailed.data.mailing.fee, 9);
  assert.equal(mailed.data.mailing.total, 250 + 2.5 + 9);
  assert.equal(mailed.data.mailing.termsVersion, mail.MAIL_TERMS_VERSION);
  const charge = charges.at(-1);
  assert.deepEqual(charge.items.map((item) => item.amountCents), [25000, 250, 900]);
  assert.match(charge.description, /final once the check is mailed/);
  assert.match(charge.receipt, /no refunds or chargebacks/);
  assert.equal(charge.metadata.termsVersion, mail.MAIL_TERMS_VERSION);
  assert.equal(charge.metadata.termsText, mail.MAIL_TERMS);
  assert.equal(charge.metadata.acknowledgedFinalAt, "2026-12-16T18:00:00.000Z");
  const row = await database.db.query("select nomination_amount_cents, mailing_cost_cents, fee_cents, total_cents, terms_text, status from nomination_mailings where id = $1", [mailed.data.mailing.id]);
  assert.deepEqual(row.rows[0], {
    nomination_amount_cents: 25000,
    mailing_cost_cents: 250,
    fee_cents: 900,
    total_cents: 26150,
    terms_text: mail.MAIL_TERMS,
    status: "mailed",
  });

  mail.usePostGrid({
    async send() {
      return { id: "", status: "failed", costCents: null, sent: false };
    },
  });
  const before = refunds.length;
  const failed = await call("/api/nominations/mail", ownerToken, {
    filledFormId: form,
    pages: 1,
    acknowledgedFinalAt: "2026-12-16T18:05:00.000Z",
  });
  assert.equal(failed.status, 502);
  assert.equal(failed.data.code, "mailing_failed");
  assert.equal(refunds.length, before + 1);
  assert.match(refunds.at(-1).reason, /before the check was sent/);
  const refunded = await database.db.query("select status, refund_ref from nomination_mailings where status = 'refunded'");
  assert.equal(refunded.rows.length, 1);
  assert.ok(refunded.rows[0].refund_ref);
});
