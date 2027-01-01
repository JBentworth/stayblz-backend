// Paid Claim Game: CLAIM_GAME_FREE=off requires a recognized subscription.
// Free beta (CLAIM_GAME_FREE unset) stays open. Stayblz billing engine, not Stripe Checkout.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.USER_CACHE = "on";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const game = require("../dist/lib/claimGame");
const cache = require("../dist/lib/userCache");

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";
const jay = "c3333333-3333-4333-8333-333333333333";
const pam = "e5555555-5555-4555-8555-555555555555";

let database, db, server, origin, token, other, admin, pro;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  const people = [
    [ann, "ann@example.test", "Ann", "Archer"],
    [ben, "ben@example.test", "Ben", "Bishop"],
    [jay, "jay@example.test", "Jay", "Admin"],
    [pam, "pam@example.test", "Pam", "Pro"],
  ];
  for (const [id, email, first, last] of people) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [id, email, first, last]);
  }
  await db.query(
    `insert into billing_methods (account_id, type, provider, provider_ref, brand, last4, exp_month, exp_year, test, status)
     values ($1, 'card', 'test', 'tok_visa', 'visa', '4242', 12, 2030, true, 'active')`,
    [ann],
  );
  await db.query(
    `insert into billing_catalog (id, kind, family, name, description, amount_cents, interval, features, status, sort)
     values
       ('stayblz_pro', 'plan', 'pro', 'Stayblz Pro', 'Stayblz Pro.', 9900, 'month', '{pro,claim_game}', 'active', 5),
       ('claim_game_pro', 'plan', 'claim_game', 'Stayblz Claim Game', 'Claim Game.', 9900, 'month', '{claim_game}', 'active', 6)`,
  );
  await db.query(
    `insert into billing_subscriptions (account_id, plan_id, family, status, amount_cents, interval)
     values ($1, 'stayblz_pro', 'pro', 'active', 9900, 'month')`,
    [pam],
  );
  token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  other = auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" });
  admin = auth.createSession({ id: jay, username: "jay@example.test", displayName: "Jay Admin", role: "admin", email: "jay@example.test" });
  pro = auth.createSession({ id: pam, username: "pam@example.test", displayName: "Pam Pro", role: "member", email: "pam@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  game.setClaimGameStatusReadMs(null);
  game.clearClaimBoardCache();
  cache.clearUserCache();
  delete process.env.CLAIM_GAME_FREE;
  delete process.env.USER_CACHE;
  for (const session of [token, other, admin, pro]) auth.destroySession(session);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { method = "GET", body, who = token } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: { Authorization: "Bearer " + who, "Content-Type": "application/json", "User-Agent": "StayblzTest/1" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const type = response.headers.get("content-type") || "";
  const data = type.includes("json") ? await response.json() : null;
  return { status: response.status, data };
}

function paidOn() {
  process.env.CLAIM_GAME_FREE = "off";
  game.clearClaimBoardCache();
  cache.clearUserCache();
}

function hangSubscriptions() {
  const original = supabase.from.bind(supabase);
  supabase.from = (table) => {
    if (table !== "billing_subscriptions") return original(table);
    const chain = {
      select() { return chain; },
      eq() { return chain; },
      in() { return chain; },
      limit() { return new Promise(() => {}); },
    };
    return chain;
  };
  return () => {
    supabase.from = original;
  };
}

test("free beta stays open when CLAIM_GAME_FREE is unset", async () => {
  delete process.env.CLAIM_GAME_FREE;
  game.clearClaimBoardCache();
  cache.clearUserCache();
  const open = await call("/api/claim-game/status", { who: other });
  assert.equal(open.status, 200);
  assert.equal(open.data.available, true);
  assert.equal(open.data.hasAccess, true);
  assert.equal(open.data.hasConsent, true);
  assert.equal(open.data.free, true);
  assert.equal(open.data.beta, true);
  assert.equal(open.data.priceCents, 0);
  assert.equal(open.data.priceFormatted, "Free");
  assert.equal(open.data.purchasable, false);
  assert.match(open.data.consentText, /free right now/i);
  assert.doesNotMatch(open.data.consentText, /\$99\/month|billed monthly/i);
  const board = await call("/api/claim-game/board", { who: other });
  assert.equal(board.status, 200, JSON.stringify(board.data));
});

test("paid mode denies a regular user with no subscription", async () => {
  paidOn();
  const status = await call("/api/claim-game/status", { who: other });
  assert.equal(status.status, 200, JSON.stringify(status.data));
  assert.equal(status.data.free, false);
  assert.equal(status.data.beta, false);
  assert.equal(status.data.priceCents, 9900);
  assert.equal(status.data.planId, "claim_game_pro");
  assert.equal(status.data.catalogAmountMatches, true);
  assert.equal(status.data.purchasable, true);
  assert.equal(status.data.hasAccess, false);
  assert.equal(status.data.subscriptionStatus, null);
  const board = await call("/api/claim-game/board", { who: other });
  assert.equal(board.status, 402);
  assert.equal(board.data.code, "PAYMENT_METHOD_REQUIRED");
});

test("paid mode denies a saved card without a subscription, and consent does not unlock", async () => {
  paidOn();
  const before = await call("/api/claim-game/status");
  assert.equal(before.data.hasPaymentMethod, true);
  assert.equal(before.data.hasAccess, false);
  const boardLocked = await call("/api/claim-game/board");
  assert.equal(boardLocked.status, 402);
  assert.equal(boardLocked.data.code, "CONSENT_REQUIRED");
  const accepted = await call("/api/claim-game/consent", { method: "POST", body: { accepted: true } });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
  assert.equal(accepted.data.hasConsent, true);
  assert.equal(accepted.data.hasAccess, false);
  const rows = await db.query("select count(*)::int as n from claim_game_consents where user_id=$1", [ann]);
  assert.equal(rows.rows[0].n, 1);
  const board = await call("/api/claim-game/board");
  assert.equal(board.status, 402);
  assert.equal(board.data.code, "SUBSCRIPTION_REQUIRED");
});

test("paid mode allows an active Claim Game subscription after consent", async () => {
  paidOn();
  await db.query(
    `insert into billing_subscriptions (account_id, plan_id, family, status, amount_cents, interval)
     values ($1, 'claim_game_pro', 'claim_game', 'active', 9900, 'month')`,
    [ann],
  );
  game.forgetClaimGameStatus(ann);
  const status = await call("/api/claim-game/status");
  assert.equal(status.data.includedInPro, true);
  assert.equal(status.data.subscriptionStatus, "active");
  assert.equal(status.data.hasAccess, true);
  const board = await call("/api/claim-game/board");
  assert.equal(board.status, 200, JSON.stringify(board.data));
});

test("paid mode allows past_due and denies canceled", async () => {
  paidOn();
  await db.query("update billing_subscriptions set status='past_due' where account_id=$1 and plan_id='claim_game_pro'", [ann]);
  game.forgetClaimGameStatus(ann);
  const pastDue = await call("/api/claim-game/status");
  assert.equal(pastDue.data.subscriptionStatus, "past_due");
  assert.equal(pastDue.data.hasAccess, true);
  assert.equal((await call("/api/claim-game/board")).status, 200);

  await db.query("update billing_subscriptions set status='canceled' where account_id=$1 and plan_id='claim_game_pro'", [ann]);
  game.forgetClaimGameStatus(ann);
  const canceled = await call("/api/claim-game/status");
  assert.equal(canceled.data.subscriptionStatus, "canceled");
  assert.equal(canceled.data.hasAccess, false);
  const board = await call("/api/claim-game/board");
  assert.equal(board.status, 402);
  assert.equal(board.data.code, "SUBSCRIPTION_REQUIRED");
});

test("paid mode still lets complimentary staff and Stayblz Pro in", async () => {
  paidOn();
  const staff = await call("/api/claim-game/status", { who: admin });
  assert.equal(staff.data.complimentary, true);
  assert.equal(staff.data.hasAccess, true);
  assert.equal((await call("/api/claim-game/board", { who: admin })).status, 200);

  const accepted = await call("/api/claim-game/consent", { method: "POST", who: pro, body: { accepted: true } });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
  const status = await call("/api/claim-game/status", { who: pro });
  assert.equal(status.data.includedInPro, true);
  assert.equal(status.data.hasAccess, true);
  assert.equal((await call("/api/claim-game/board", { who: pro })).status, 200);
});

test("paid mode reports a catalog amount mismatch and does not offer a purchasable plan", async () => {
  paidOn();
  await db.query("update billing_catalog set amount_cents=8800 where id='claim_game_pro'");
  game.forgetClaimGameStatus(ann);
  try {
    const status = await call("/api/claim-game/status");
    assert.equal(status.data.planId, "claim_game_pro");
    assert.equal(status.data.catalogAmountCents, 8800);
    assert.equal(status.data.catalogAmountMatches, false);
    assert.equal(status.data.purchasable, false);
    assert.equal(status.data.priceCents, 9900);
  } finally {
    await db.query("update billing_catalog set amount_cents=9900 where id='claim_game_pro'");
  }
});

test("paid mode timeout fails closed for a regular user", async () => {
  paidOn();
  game.setClaimGameStatusReadMs(40);
  const restore = hangSubscriptions();
  try {
    const status = await call("/api/claim-game/status");
    assert.equal(status.status, 200, JSON.stringify(status.data));
    assert.equal(status.data.hasAccess, false);
    assert.equal(status.data.includedInPro, false);
    const board = await call("/api/claim-game/board");
    assert.equal(board.status, 402);
    const staff = await call("/api/claim-game/status", { who: admin });
    assert.equal(staff.data.hasAccess, true);
    assert.equal(staff.data.complimentary, true);
  } finally {
    restore();
    game.setClaimGameStatusReadMs(null);
  }
});

test("billing subscription create and cancel clear the claim-status cache", async () => {
  paidOn();
  await db.query("delete from billing_subscriptions where account_id=$1 and plan_id='claim_game_pro'", [ann]);
  game.forgetClaimGameStatus(ann);
  const locked = await call("/api/claim-game/status");
  assert.equal(locked.data.hasAccess, false);

  const method = (await db.query("select id from billing_methods where account_id=$1 and status='active' limit 1", [ann])).rows[0].id;
  const started = await call("/api/billing/subscriptions", {
    method: "POST",
    body: { planId: "claim_game_pro", methodId: method, key: randomUUID().replace(/-/g, "") },
  });
  assert.equal(started.status, 201, JSON.stringify(started.data));
  assert.equal(started.data.subscription.status, "active");
  const opened = await call("/api/claim-game/status");
  assert.equal(opened.data.hasAccess, true, JSON.stringify(opened.data));
  assert.equal(opened.data.subscriptionStatus, "active");

  const canceled = await call(`/api/billing/subscriptions/${started.data.subscription.id}/cancel`, { method: "POST", body: {} });
  assert.equal(canceled.status, 200, JSON.stringify(canceled.data));
  await db.query("update billing_subscriptions set status='canceled', cancel_at_period_end=false where id=$1", [started.data.subscription.id]);
  game.forgetClaimGameStatus(ann);
  const closed = await call("/api/claim-game/status");
  assert.equal(closed.data.hasAccess, false);
});
