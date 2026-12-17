const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { createHash, createSign, generateKeyPairSync } = require("node:crypto");

process.env.NODE_ENV = "test";
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.BANK_TOKEN_ENC_KEY = Buffer.alloc(32, 7).toString("base64");
delete process.env.FEATURE_BANK_LINK;

const { encryptToken, decryptToken } = require("../dist/lib/bankCrypto");
const { bankLinkOn } = require("../dist/lib/features");
const { bankStaff } = require("../dist/routes/bankLink");
const { categorize, matchInvoice, summarize, transactionsCsv } = require("../dist/lib/bankCategories");
const { applySyncPage, drainSync } = require("../dist/lib/bankSync");
const { verifyPlaidWebhook } = require("../dist/lib/plaidWebhook");

const secret = "access-sandbox-not-a-real-token";

test("a bank token encrypts and decrypts, and the stored text is not the token", () => {
  const packed = encryptToken(secret);
  assert.equal(packed.includes(secret), false);
  assert.equal(decryptToken(packed), secret);
  process.env.BANK_TOKEN_ENC_KEY = Buffer.alloc(32, 9).toString("base64");
  assert.throws(() => decryptToken(packed), /bank_key/);
  process.env.BANK_TOKEN_ENC_KEY = Buffer.alloc(32, 7).toString("base64");
  assert.throws(() => encryptToken(""), /bank_key/);
});

test("bank linking is on only when the flag is exactly on", () => {
  assert.equal(bankLinkOn(), false);
  process.env.FEATURE_BANK_LINK = "ON";
  assert.equal(bankLinkOn(), false);
  process.env.FEATURE_BANK_LINK = "true";
  assert.equal(bankLinkOn(), false);
  process.env.FEATURE_BANK_LINK = "on";
  assert.equal(bankLinkOn(), true);
  delete process.env.FEATURE_BANK_LINK;
});

test("only an owner or manager can see the stable bank", () => {
  assert.equal(bankStaff("owner"), true);
  assert.equal(bankStaff("manager"), true);
  assert.equal(bankStaff("member"), false);
  assert.equal(bankStaff(""), false);
});

test("sync keeps the cursor from the last applied page and marks removed rows", async () => {
  const page = (cursor, hasMore, id) => ({
    added: [{ plaidId: id, accountId: "acc", amountCents: 1200, date: "2026-03-01", name: "Feed store", merchant: "Feed store", pending: false, primary: "GENERAL_MERCHANDISE", detailed: "" }],
    modified: [],
    removed: cursor === "c1" ? ["txn-1"] : [],
    nextCursor: cursor === "" ? "c1" : "c2",
    hasMore,
  });
  const drained = await drainSync("", async (cursor) => page(cursor, cursor === "", cursor === "" ? "txn-1" : "txn-2"));
  assert.equal(drained.cursor, "c2");
  assert.equal(drained.pages.length, 2);
  let book = new Map();
  let stored = "";
  for (const next of drained.pages) {
    const applied = applySyncPage(book, next);
    book = applied.rows;
    stored = applied.cursor;
  }
  assert.equal(stored, "c2");
  assert.equal(book.get("txn-1").removed, true);
  assert.equal(book.get("txn-2").removed, false);
  await assert.rejects(drainSync("c1", async () => { throw new Error("page"); }));
});

test("rules win, and a deposit maps to income", () => {
  const rules = [{ match: "hay barn", category: "feed" }];
  assert.equal(categorize({ primary: "INCOME", detailed: "INCOME_OTHER", name: "Hay Barn deposit", merchant: "Hay Barn", amountCents: -5000, rules }), "feed");
  assert.equal(categorize({ primary: "MEDICAL", detailed: "VETERINARY", name: "Clinic", merchant: "Clinic", amountCents: 8000, rules: [] }), "vet");
  assert.equal(categorize({ primary: "INCOME", detailed: "INCOME_OTHER", name: "Owner", merchant: "Owner", amountCents: -25000, rules: [] }), "client_payments");
  assert.equal(categorize({ primary: "GENERAL_MERCHANDISE", detailed: "", name: "Store", merchant: "Store", amountCents: 4000, rules: [] }), "equipment");
});

test("a deposit matches one open invoice inside the date window", () => {
  const txn = { amountCents: -15000, bookedOn: "2026-04-02", personal: false, excluded: false, pending: false, removed: false };
  const invoices = [
    { id: "inv-1", number: "104", balanceCents: 15000, dueOn: "2026-04-01", accountId: "acct" },
    { id: "inv-2", number: "105", balanceCents: 9000, dueOn: "2026-04-01", accountId: null },
  ];
  assert.equal(matchInvoice(txn, invoices)?.id, "inv-1");
  assert.equal(matchInvoice({ ...txn, amountCents: 15000 }, invoices), null);
  assert.equal(matchInvoice({ ...txn, personal: true }, invoices), null);
  assert.equal(matchInvoice(txn, [...invoices, { ...invoices[0], id: "inv-3", number: "106" }]), null);
  assert.equal(matchInvoice({ ...txn, bookedOn: "2026-06-01" }, invoices), null);
});

test("a csv cell that starts like a formula is quoted as text", () => {
  const csv = transactionsCsv([{ bookedOn: "2026-01-02", name: "=cmd", amountCents: -100, category: "purses", horseName: "+horse", personal: false, excluded: false }]);
  assert.match(csv, /"'=cmd"/);
  assert.match(csv, /"'\+horse"/);
});

test("a webhook signature must match the body and be recent", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  jwk.kid = "test-key";
  const raw = Buffer.from(JSON.stringify({ webhook_type: "TRANSACTIONS", webhook_code: "SYNC_UPDATES_AVAILABLE", item_id: "item-1" }));
  const sign = (body, iat) => {
    const header = Buffer.from(JSON.stringify({ alg: "ES256", kid: "test-key" })).toString("base64url");
    const payload = Buffer.from(JSON.stringify({ iat, request_body_sha256: createHash("sha256").update(body).digest("hex") })).toString("base64url");
    const signer = createSign("SHA256");
    signer.update(`${header}.${payload}`);
    signer.end();
    const sig = signer.sign({ key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
    return `${header}.${payload}.${sig}`;
  };
  const now = Date.now();
  const event = verifyPlaidWebhook(raw, sign(raw, Math.floor(now / 1000)), jwk, now);
  assert.equal(event.webhook_code, "SYNC_UPDATES_AVAILABLE");
  assert.throws(() => verifyPlaidWebhook(Buffer.from("other"), sign(raw, Math.floor(now / 1000)), jwk, now), /webhook_signature/);
  assert.throws(() => verifyPlaidWebhook(raw, sign(raw, Math.floor(now / 1000) - 600), jwk, now), /webhook_signature/);
});

test("profit ignores personal and excluded rows", () => {
  const summary = summarize([
    { id: "1", bookedOn: "2026-03-02", name: "Purse", amountCents: -10000, category: "purses", horseId: "h1", horseName: "Ace", personal: false, excluded: false, pending: false, removed: false, splits: [] },
    { id: "2", bookedOn: "2026-03-03", name: "Feed", amountCents: 2500, category: "feed", horseId: "h1", horseName: "Ace", personal: false, excluded: false, pending: false, removed: false, splits: [] },
    { id: "3", bookedOn: "2026-03-04", name: "Lunch", amountCents: 1500, category: "other_expense", horseId: null, horseName: "", personal: true, excluded: false, pending: false, removed: false, splits: [] },
  ], "2026-03-01", "2026-03-31");
  assert.equal(summary.incomeCents, 10000);
  assert.equal(summary.expenseCents, 2500);
  assert.equal(summary.netCents, 7500);
  assert.equal(summary.horses[0].netCents, 7500);
});

const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const ownerId = "a1111111-1111-4111-8111-111111111111";
const memberId = "b2222222-2222-4222-8222-222222222222";
const stableId = "c3333333-3333-4333-8333-333333333333";
let server;
let origin;
let ownerToken;
let memberToken;
let database;

before(async () => {
  database = await installDatabase(supabase);
  await database.db.exec(
    `insert into auth.users (id, email) values ('${ownerId}', 'owner@example.test'), ('${memberId}', 'member@example.test');
     insert into public.member_stables (id, name, owner_id) values ('${stableId}', 'Supreme Q Racing', '${ownerId}');
     insert into public.stable_memberships (stable_id, user_id, display_name, role) values
       ('${stableId}', '${ownerId}', 'Owner', 'owner'),
       ('${stableId}', '${memberId}', 'Hand', 'member');`,
  );
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  ownerToken = auth.createSession({ id: ownerId, username: "owner@example.test", displayName: "Owner", role: "member", email: "owner@example.test" });
  memberToken = auth.createSession({ id: memberId, username: "member@example.test", displayName: "Hand", role: "member", email: "member@example.test" });
});

after(async () => {
  auth.destroySession(ownerToken);
  auth.destroySession(memberToken);
  delete process.env.FEATURE_BANK_LINK;
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(token, path) {
  const response = await fetch(origin + path, { headers: { authorization: "Bearer " + token, "x-stayblz-stable": stableId } });
  return { status: response.status, body: await response.json().catch(() => null) };
}

test("the bank routes stay hidden until the flag is on, and a member still cannot open them", async () => {
  delete process.env.FEATURE_BANK_LINK;
  const hidden = await call(ownerToken, "/api/workspace/billing/bank/accounts");
  assert.equal(hidden.status, 404);
  assert.equal(hidden.body.code, "route_not_found");
  process.env.FEATURE_BANK_LINK = "on";
  const member = await call(memberToken, "/api/workspace/billing/bank/accounts");
  assert.equal(member.status, 403);
  assert.equal(member.body.code, "billing_staff_only");
  const owner = await call(ownerToken, "/api/workspace/billing/bank/accounts");
  assert.equal(owner.status, 200);
  assert.equal(JSON.stringify(owner.body).includes("access_token"), false);
  assert.equal(owner.body.loginRequired, false);
});

test("a link token is refused until the owner accepts the bank connection", async () => {
  process.env.FEATURE_BANK_LINK = "on";
  const refused = await fetch(origin + "/api/workspace/billing/bank/link-token", {
    method: "POST",
    headers: { authorization: "Bearer " + ownerToken, "x-stayblz-stable": stableId, "content-type": "application/json" },
    body: JSON.stringify({ consentAccepted: false }),
  });
  const body = await refused.json();
  assert.equal(refused.status, 400);
  assert.equal(body.code, "consent_required");
});
