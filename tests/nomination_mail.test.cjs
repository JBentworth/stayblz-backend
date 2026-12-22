const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { createHmac } = require("node:crypto");
const express = require("express");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
delete process.env.FEATURE_NOMINATION_MAIL;
delete process.env.POSTGRID_API_KEY;
delete process.env.POSTGRID_BANK_ACCOUNT_ID;
delete process.env.POSTGRID_WEBHOOK_SECRET;

const math = require("../dist/lib/nominationMailMath");
const features = require("../dist/lib/features");
const mail = require("../dist/lib/nominationMail");
const routes = require("../dist/routes/nominationMail");
const auth = require("../dist/middleware/auth");
const { ChequeNotCreated, createPostgridCheque } = require("../dist/lib/postgridCheque");

const owner = "a1111111-1111-4111-8111-111111111111";
const horse = "11111111-1111-4111-8111-111111111111";
const race = "44444444-4444-4444-8444-444444444444";
const otherRace = "55555555-5555-4555-8555-555555555555";

const payee = {
  status: "verified",
  payable_to: "Los Alamitos Quarter Horse Racing Association",
  name: "Los Alamitos",
  address_line1: "4961 Katella Ave",
  address_line2: "",
  city: "Cypress",
  state: "CA",
  zip: "90630",
};

function context(overrides = {}) {
  return {
    horseId: horse,
    raceId: race,
    horseName: "Fast Colt",
    raceName: "Two Year Old",
    ownerName: "Ada Owner",
    amountCents: 25000,
    payee,
    formPdf: null,
    ...overrides,
  };
}

function memory() {
  const rows = [];
  return {
    rows,
    async context(_viewer, horseId, raceId) {
      if (raceId === otherRace) return context({ raceId, payee: { ...payee, address_line1: "" } });
      return context({ horseId, raceId });
    },
    async findOpen(horseId, raceId) {
      return rows.find((row) => row.horseId === horseId && row.raceId === raceId && ["pending_payment", "paid", "mailing", "mailed", "in_transit", "delivered"].includes(row.status)) ?? null;
    },
    async insert(row) {
      const saved = { ...row, createdAt: new Date().toISOString() };
      rows.push(saved);
      return saved;
    },
    async save(row) {
      const index = rows.findIndex((item) => item.id === row.id);
      if (index < 0) throw new Error("missing");
      rows[index] = row;
      return row;
    },
    async move(row, from) {
      const index = rows.findIndex((item) => item.id === row.id && item.status === from.status);
      // Nothing in these tests is ever left idle.
      if (index < 0 || from.idleBefore) return null;
      if (from.refundedAt === null && rows[index].refundedAt) return null;
      if (from.postgridId === "" && rows[index].postgridId) return null;
      rows[index] = { ...row };
      return rows[index];
    },
    async get(id) {
      return rows.find((row) => row.id === id) ?? null;
    },
    async findByCheque(postgridId) {
      return rows.find((row) => row.postgridId === postgridId) ?? null;
    },
    async list() {
      return rows;
    },
  };
}

let server;
let origin;
let token;
let store;
let starts;
let refunds;
let cheques;

function charger() {
  return {
    async start() {
      starts += 1;
      return { checkoutUrl: "https://checkout.test/pay", clientSecret: null, providerRef: "cs_test_session" };
    },
    async paid(ref) {
      return ref === "cs_test_session";
    },
    async paidAt() {
      return new Date().toISOString();
    },
    async state() {
      return "open";
    },
    async expire() {
      throw new Error("no checkout is replaced in these tests");
    },
    async refund() {
      refunds += 1;
    },
  };
}

async function call(path, options = {}) {
  const response = await fetch(origin + path, {
    method: options.method ?? "GET",
    headers: {
      ...(options.token === false ? {} : { Authorization: "Bearer " + token }),
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers ?? {}),
    },
    body: options.raw ?? (options.body ? JSON.stringify(options.body) : undefined),
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

before(async () => {
  store = memory();
  starts = 0;
  refunds = 0;
  cheques = [];
  mail.useNominationMail({
    store,
    charger: charger(),
    sender: async (input) => {
      cheques.push(input);
      if (input.raceName === "Boom") throw new ChequeNotCreated("PostGrid refused the cheque (400).");
      return { id: "cheque_test", status: "ready", imbStatus: null, trackingNumber: null };
    },
    wait: async () => {},
  });
  const app = express();
  app.use((req, res, next) => {
    if (req.path === "/api/nominations/mail/postgrid") return next();
    return express.json()(req, res, next);
  });
  app.use("/api/nominations", routes.default);
  app.use("/api/admin/nominations", routes.nominationMailAdminRoutes);
  server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const address = server.address();
  origin = `http://127.0.0.1:${address.port}`;
  token = auth.createSession({ id: owner, username: "owner@example.test", displayName: "Ada Owner", role: "admin", email: "owner@example.test" });
});

after(async () => {
  mail.useNominationMail({ store: null, charger: null, sender: null, wait: null });
  if (server) await new Promise((resolve) => server.close(resolve));
});

test("the $9 fee sits on top of the cheque and each extra page", () => {
  const cover = math.mailTotals(25000, 1);
  assert.equal(cover.feeCents, 900);
  assert.equal(cover.mailingCents, 118 + 21);
  assert.equal(cover.providerCostCents, cover.mailingCents);
  assert.equal(cover.totalCents, 25000 + 139 + 900);
  const longer = math.mailTotals(25000, 3);
  assert.equal(longer.mailingCents, 118 + 63);
  assert.equal(longer.totalCents, 25000 + longer.mailingCents + 900);
  const quote = math.quoteAmounts(25000, 1);
  assert.equal(quote.fee, 9);
  assert.equal(quote.nominationAmount, 250);
  assert.equal(quote.mailingCost, 1.39);
  assert.equal(quote.total, 260.39);
});

test("mail stays off unless the flag is exactly on, and a missing address is not guessed", async () => {
  delete process.env.FEATURE_NOMINATION_MAIL;
  assert.equal(features.nominationMailOn(), false);
  process.env.FEATURE_NOMINATION_MAIL = "true";
  assert.equal(features.nominationMailOn(), false);
  process.env.FEATURE_NOMINATION_MAIL = "ON";
  assert.equal(features.nominationMailOn(), false);
  const off = await call("/api/nominations/mail/quote?horseId=" + horse + "&raceId=" + race);
  assert.equal(off.status, 404);
  assert.equal(off.data.code, "route_not_found");

  const missing = math.mailAvailability({ payee: { ...payee, address_line1: "" }, amountCents: 25000 });
  assert.equal(missing.available, false);
  assert.match(missing.reason, /mailing address/);
  const noPayee = math.mailAvailability({ payee: null, amountCents: 25000 });
  assert.match(noPayee.reason, /official payee/);
  const ready = math.mailAvailability({ payee, amountCents: 25000 });
  assert.equal(ready.available, true);
  assert.equal(ready.payee, payee.payable_to);
  assert.match(ready.address, /4961 Katella Ave/);
});

test("a second try reuses the mailing, and a cheque is not created without an address", async () => {
  process.env.FEATURE_NOMINATION_MAIL = "on";
  const now = new Date().toISOString();
  const missing = await call("/api/nominations/mail", { method: "POST", body: { horseId: horse, raceId: race } });
  assert.equal(missing.status, 400);
  assert.match(missing.data.error, /final/);
  const blocked = await call("/api/nominations/mail", { method: "POST", body: { horseId: horse, raceId: otherRace, acknowledgedFinalAt: now } });
  assert.equal(blocked.status, 400);
  assert.match(blocked.data.error, /mailing address/);
  assert.equal(cheques.length, 0);

  const first = await call("/api/nominations/mail", { method: "POST", body: { horseId: horse, raceId: race, acknowledgedFinalAt: now } });
  assert.equal(first.status, 201);
  assert.equal(first.data.checkoutUrl, "https://checkout.test/pay");
  const second = await call("/api/nominations/mail", { method: "POST", body: { horseId: horse, raceId: race, acknowledgedFinalAt: now } });
  assert.equal(second.status, 201);
  assert.equal(second.data.mailingId, first.data.mailingId);
  assert.equal(starts, 1);
});

test("a failed cheque is retried and then refunded, and the cheque amount is only the nomination", async () => {
  process.env.FEATURE_NOMINATION_MAIL = "on";
  const boomHorse = "22222222-2222-4222-8222-222222222222";
  store.context = async (_viewer, horseId, raceId) => context({ horseId, raceId, raceName: "Boom" });
  const started = await call("/api/nominations/mail", { method: "POST", body: { horseId: boomHorse, raceId: race, acknowledgedFinalAt: new Date().toISOString() } });
  assert.equal(started.status, 201);
  const status = await call("/api/nominations/mail/" + started.data.mailingId);
  assert.equal(status.status, 200);
  assert.equal(status.data.status, "refunded");
  assert.equal(refunds, 1);
  const attempts = cheques.filter((item) => item.raceName === "Boom");
  assert.equal(attempts.length, 3);
  assert.equal(new Set(attempts.map((item) => item.idempotencyKey)).size, 1);
  assert.equal(attempts[0].nominationCents, 25000);
  assert.ok(attempts.every((item) => item.idempotencyKey === "nomination-mail:" + started.data.mailingId));
});

const chequeRequest = {
  idempotencyKey: "nomination-mail:one",
  nominationCents: 25000,
  payee: "Payee",
  line1: "1 Track Road",
  line2: "",
  city: "Cypress",
  state: "CA",
  zip: "90630",
  horseName: "Fast Colt",
  raceName: "Two Year Old",
  ownerName: "Ada Owner",
  amountLabel: "$250.00",
  formPdf: null,
};
const chequeEnv = { POSTGRID_API_KEY: "test-only", POSTGRID_BANK_ACCOUNT_ID: "bank_test" };

test("only a clear refusal from PostGrid counts as no cheque made", async () => {
  const failure = async (answer, env = chequeEnv) => {
    try {
      await createPostgridCheque(chequeRequest, answer, env);
    } catch (error) {
      return error;
    }
    return assert.fail("the cheque should have failed");
  };
  for (const status of [400, 401, 403, 404, 422]) {
    assert.ok((await failure(async () => Response.json({ error: {} }, { status }))) instanceof ChequeNotCreated, String(status));
  }
  let asked = 0;
  const unset = await failure(async () => {
    asked += 1;
    return Response.json({ id: "cheque" });
  }, {});
  assert.ok(unset instanceof ChequeNotCreated, "nothing is sent without the PostGrid settings");
  assert.equal(asked, 0);
  const unknown = {
    lost: async () => {
      throw new Error("socket closed");
    },
    unreadable: async () => new Response("<html>", { status: 200 }),
    "no id": async () => Response.json({}),
  };
  for (const status of [408, 409, 429, 500, 502, 503]) unknown[status] = async () => Response.json({ error: {} }, { status });
  for (const [name, answer] of Object.entries(unknown)) {
    assert.ok(!((await failure(answer)) instanceof ChequeNotCreated), `${name}: a cheque may have been made`);
  }
});

test("a cheque tried again sends the same key, fields, and letter", async () => {
  const form = await math.letterPdf({ horse: "Form", race: "Form", owner: "", amount: "", payee: "", formPdf: null });
  const sent = [];
  const answer = async (_url, options) => {
    const fields = {};
    for (const [name, value] of options.body) fields[name] = typeof value === "string" ? value : Buffer.from(await value.arrayBuffer()).toString("base64");
    sent.push({ key: options.headers["Idempotency-Key"], fields });
    return Response.json({ id: "cheque" });
  };
  await createPostgridCheque({ ...chequeRequest, formPdf: form }, answer, chequeEnv);
  // PDF dates are to the second.
  await new Promise((resolve) => setTimeout(resolve, 1100));
  await createPostgridCheque({ ...chequeRequest, formPdf: form }, answer, chequeEnv);
  assert.ok(sent[0].fields.letterPDF.length > 100);
  assert.deepEqual(sent[1], sent[0]);
});

test("nomination mail names a missing or malformed webhook secret and never shows it", () => {
  const good = "whsec_nominationtestsecret";
  const shared = "whsec_billingtestsecret";
  const read = (env) => mail.mailWebhookSecret(env);
  assert.deepEqual(read({ NODE_ENV: "production", STRIPE_NOMINATION_WEBHOOK_SECRET: good }), { secret: good, problem: null });
  assert.deepEqual(read({ NODE_ENV: "production" }), { secret: null, problem: "STRIPE_NOMINATION_WEBHOOK_SECRET is missing" });
  assert.equal(read({ NODE_ENV: "production", STRIPE_WEBHOOK_SECRET: shared }).secret, null, "production never uses the billing secret");
  assert.equal(read({ RENDER: "true", STRIPE_WEBHOOK_SECRET: shared }).secret, null);
  assert.deepEqual(read({ NODE_ENV: "development", STRIPE_WEBHOOK_SECRET: shared }), { secret: shared, problem: "STRIPE_NOMINATION_WEBHOOK_SECRET is missing" });
  const bad = read({ NODE_ENV: "development", STRIPE_NOMINATION_WEBHOOK_SECRET: "sk_test_wrongvalue", STRIPE_WEBHOOK_SECRET: shared });
  assert.equal(bad.secret, null, "a malformed secret is not quietly replaced");
  assert.match(bad.problem, /^STRIPE_NOMINATION_WEBHOOK_SECRET isn't/);
  assert.ok(!bad.problem.includes("wrongvalue"));
});

test("a signed PostGrid webhook moves the cheque forward", async () => {
  process.env.FEATURE_NOMINATION_MAIL = "on";
  process.env.POSTGRID_WEBHOOK_SECRET = "hook-secret";
  store.context = async (_viewer, horseId, raceId) => context({ horseId, raceId, raceName: "Two Year Old" });
  const freshHorse = "33333333-3333-4333-8333-333333333333";
  const started = await call("/api/nominations/mail", { method: "POST", body: { horseId: freshHorse, raceId: race, acknowledgedFinalAt: new Date().toISOString() } });
  const viewed = await call("/api/nominations/mail/" + started.data.mailingId);
  assert.equal(viewed.data.status, "mailing");
  const body = JSON.stringify({ data: { id: "cheque_test", status: "processed_for_delivery", trackingNumber: "9400" } });
  const stamp = String(Date.now());
  const signature = createHmac("sha256", "hook-secret").update(`${stamp}.${body}`).digest("hex");
  const bad = await call("/api/nominations/mail/postgrid", { method: "POST", raw: body, headers: { "PostGrid-Signature": "t=1,v1=abcd" } });
  assert.equal(bad.status, 400);
  const good = await call("/api/nominations/mail/postgrid", {
    method: "POST",
    raw: body,
    headers: { "PostGrid-Signature": `t=${stamp},v1=${signature}` },
  });
  assert.equal(good.status, 200);
  const again = await call("/api/nominations/mail/" + started.data.mailingId);
  assert.equal(again.data.status, "mailed");
  assert.equal(again.data.tracking, "9400");
  assert.ok(again.data.timeline.some((step) => step.label === "Mailed"));
});
