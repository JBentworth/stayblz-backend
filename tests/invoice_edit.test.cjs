// Barn Office can edit an open unpaid invoice after it was sent. Real SQL (PGlite) through the real API.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { installDatabase } = require("./support/pgrest.cjs");
const { withFeeAcceptance } = require("./support/feeAccept.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.BILLING_LINK_PAY_LIMIT = "10000";
const { app } = require("../dist/app");
delete process.env.YOUTUBE_API_KEY;
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const mail = require("../dist/lib/transactionalEmail");

const ben = "b2222222-2222-4222-8222-222222222222";
const cat = "c3333333-3333-4333-8333-333333333333";
const dan = "d4444444-4444-4444-8444-444444444444";
const eve = "e5555555-5555-4555-8555-555555555555";
const people = {
  [ben]: ["Ben", "Bishop", "member"],
  [cat]: ["Cat", "Carter", "member"],
  [dan]: ["Dan", "Diaz", "member"],
  [eve]: ["Eve", "Evans", "member"],
};
const tokens = new Map();
let db, database, server, origin, stable, otherStable, horseId;
const mailed = [];

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, [first, last, role]] of Object.entries(people)) {
    const email = first.toLowerCase() + "@example.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [id, email, first, last]);
    tokens.set(id, auth.createSession({ id, username: email, displayName: `${first} ${last}`, role, email }));
  }
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  const created = await call(ben, "/api/workspaces", { body: { name: "Edit Barn" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  stable = created.data.stable.id;
  await db.query("insert into stable_memberships(stable_id,user_id,display_name,role) values($1,$2,'Cat Carter','manager'),($1,$3,'Dan Diaz','member')", [stable, cat, dan]);
  const other = await call(eve, "/api/workspaces", { body: { name: "Other Barn" } });
  assert.equal(other.status, 201, JSON.stringify(other.data));
  otherStable = other.data.stable.id;
  const horse = await db.query("insert into member_horses(stable_id,inventory,tracking,created_by) values($1,$2,'{}',$3) returning id", [stable, { horseName: "Night Owl" }, ben]);
  horseId = horse.rows[0].id;
  const setup = await sb(ben, "/setup", {
    method: "PUT",
    body: {
      legalName: "Edit Barn LLC",
      businessType: "company",
      email: "office@edit.test",
      statementName: "EDIT BARN",
      invoicePrefix: "EB",
      termsDays: 15,
      acceptTerms: true,
      payoutToken: "btok_ok",
      payoutHolder: "Edit Barn LLC",
    },
  });
  assert.equal(setup.status, 200, JSON.stringify(setup.data));
  await db.query("update billing_settings set bank_settle_minutes = 30, payout_delay_days = 0");
  mail.useTransactionalEmailFetch(async (url, init) => {
    mailed.push({ url: String(url), body: JSON.parse(String(init.body)) });
    return { ok: true, status: 200, json: async () => ({ id: "email_edit" }) };
  });
});

after(async () => {
  mail.useTransactionalEmailFetch(null);
  for (const token of tokens.values()) auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(user, path, { body, method, team } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: {
      ...(user ? { Authorization: "Bearer " + tokens.get(user) } : {}),
      "Content-Type": "application/json",
      ...(team ? { "X-Stayblz-Stable": team } : {}),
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
const key = () => randomUUID().replace(/-/g, "");
const sb = (user, path, opts = {}) => call(user, "/api/workspace/billing" + path, { ...opts, team: opts.team ?? stable });

async function client(name) {
  const r = await sb(ben, "/clients", { body: { name, email: name.toLowerCase().replace(/\s+/g, "") + "@example.test" } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data.client.id;
}

async function sentInvoice(clientId, lines, extra = {}) {
  const draft = await sb(ben, "/invoices", { body: { clientId, lines, dueOn: "2026-12-31", memo: "Original note", ...extra } });
  assert.equal(draft.status, 201, JSON.stringify(draft.data));
  const sent = await sb(ben, `/invoices/${draft.data.invoice.id}/send`, { body: { email: false } });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  return sent.data.invoice;
}

function editBody(invoice, lines, extra = {}) {
  return {
    confirm: true,
    updatedAt: invoice.updatedAt,
    clientId: invoice.clientId,
    lines,
    dueOn: extra.dueOn ?? "2027-01-15",
    memo: extra.memo ?? "Updated note",
    ...extra,
  };
}

function linesFromGet(invoice) {
  return invoice.lines.map((line) => ({
    category: line.category,
    description: line.description,
    quantity: Number(line.quantity),
    unitCents: Number(line.unit),
    taxable: line.taxable,
    horseId: line.horseId,
    serviceOn: line.serviceOn,
    shareBps: line.shareBps,
    chargeId: line.chargeId,
  }));
}

test("GET says an open unpaid invoice can be edited; drafts stay editable", async () => {
  const c = await client("Open Client");
  const draft = await sb(ben, "/invoices", { body: { clientId: c, lines: [{ category: "board", description: "Board", quantity: 1, unitCents: 5000 }] } });
  const draftGet = await sb(ben, `/invoices/${draft.data.invoice.id}`);
  assert.equal(draftGet.data.invoice.canEdit, true);
  assert.equal(draftGet.data.invoice.editBlockedReason, null);
  const invoice = await sentInvoice(c, [{ category: "board", description: "Board", quantity: 1, unitCents: 5000 }]);
  const got = await sb(cat, `/invoices/${invoice.id}`);
  assert.equal(got.status, 200);
  assert.equal(got.data.invoice.canEdit, true);
  assert.equal(got.data.invoice.editBlockedReason, null);
  assert.equal(got.data.invoice.status, "open");
  assert.equal(typeof got.data.invoice.updatedAt, "string");
  assert.ok(got.data.invoice.updatedAt);
  assert.equal(got.data.invoice.lines[0].chargeId, null);
  assert.equal(got.data.invoice.lines[0].horseId, null);
  assert.equal(got.data.invoice.lines[0].serviceOn, null);
});

test("owner or manager can edit lines, due date, and note; number, status, and pay link stay", async () => {
  mailed.length = 0;
  const c = await client("Line Client");
  const invoice = await sentInvoice(c, [
    { category: "training", description: "Training", quantity: 1, unitCents: 10000, horseId },
    { category: "vet", description: "Vet", quantity: 1, unitCents: 2500 },
  ]);
  const edited = await sb(cat, `/invoices/${invoice.id}`, {
    method: "PUT",
    body: editBody(invoice, [
      { category: "training", description: "Training adjusted", quantity: 2, unitCents: 8000, horseId },
    ]),
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  assert.equal(edited.data.invoice.number, invoice.number);
  assert.equal(edited.data.invoice.status, "open");
  assert.equal(edited.data.invoice.payToken, invoice.payToken);
  assert.equal(edited.data.invoice.dueOn, "2027-01-15");
  assert.equal(edited.data.invoice.memo, "Updated note");
  assert.equal(edited.data.invoice.total, 16000);
  assert.equal(edited.data.invoice.lines.length, 1);
  assert.equal(edited.data.invoice.lines[0].description, "Training adjusted");
  assert.equal(edited.data.invoice.canEdit, true);
  const link = await call(null, `/api/pay/${invoice.payToken}`);
  assert.equal(link.status, 200);
  assert.equal(link.data.invoice.total, 16000);
  assert.equal(link.data.invoice.memo, "Updated note");
  const events = await db.query("select event, detail from billing_events where invoice_id=$1 and event='invoice.edited'", [invoice.id]);
  assert.equal(events.rows.length, 1);
  assert.equal(Number(events.rows[0].detail.beforeTotal), 12500);
  assert.equal(Number(events.rows[0].detail.afterTotal), 16000);
  assert.equal(mailed.length, 0, "editing never emails the client");
});

test("edit refuses missing confirm, stale updatedAt, another barn, and a member", async () => {
  const c = await client("Guard Client");
  const invoice = await sentInvoice(c, [{ category: "board", description: "Board", quantity: 1, unitCents: 4000 }]);
  const noConfirm = await sb(ben, `/invoices/${invoice.id}`, {
    method: "PUT",
    body: { updatedAt: invoice.updatedAt, lines: [{ category: "board", description: "Board", quantity: 1, unitCents: 4100 }], memo: "x", dueOn: "2027-01-01" },
  });
  assert.equal(noConfirm.status, 400);
  assert.equal(noConfirm.data.code, "confirm_required");
  const first = await sb(ben, `/invoices/${invoice.id}`, {
    method: "PUT",
    body: editBody(invoice, [{ category: "board", description: "Board", quantity: 1, unitCents: 4200 }]),
  });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  const stale = await sb(cat, `/invoices/${invoice.id}`, {
    method: "PUT",
    body: editBody(invoice, [{ category: "board", description: "Board", quantity: 1, unitCents: 4300 }]),
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.data.code, "invoice_changed");
  assert.equal((await sb(dan, `/invoices/${invoice.id}`)).status, 403);
  const other = await call(eve, `/api/workspace/billing/invoices/${invoice.id}`, { team: otherStable });
  assert.equal(other.status, 404);
  const steal = await call(eve, `/api/workspace/billing/invoices/${invoice.id}`, {
    method: "PUT",
    team: otherStable,
    body: editBody(first.data.invoice, [{ category: "board", description: "Stolen", quantity: 1, unitCents: 1 }]),
  });
  assert.equal(steal.status, 404);
});

test("paid, part-paid, in-progress, cancelled, and disputed invoices cannot be edited", async () => {
  const c = await client("Block Client");
  const paid = await sentInvoice(c, [{ category: "board", description: "Board", quantity: 1, unitCents: 3000 }]);
  const cash = await sb(ben, `/invoices/${paid.id}/payments`, { body: { channel: "offline", offlineKind: "cash", amountCents: 3000, key: key() } });
  assert.equal(cash.status, 200, JSON.stringify(cash.data));
  const paidGet = await sb(ben, `/invoices/${paid.id}`);
  assert.equal(paidGet.data.invoice.canEdit, false);
  assert.match(paidGet.data.invoice.editBlockedReason, /payment|paid/i);
  const paidEdit = await sb(ben, `/invoices/${paid.id}`, {
    method: "PUT",
    body: editBody(paidGet.data.invoice, [{ category: "board", description: "Board", quantity: 1, unitCents: 3100 }]),
  });
  assert.equal(paidEdit.status, 409);

  const partial = await sentInvoice(c, [{ category: "board", description: "Board", quantity: 1, unitCents: 8000 }]);
  const part = await sb(ben, `/invoices/${partial.id}/payments`, { body: { channel: "offline", offlineKind: "check", amountCents: 1000, key: key() } });
  assert.equal(part.status, 200, JSON.stringify(part.data));
  const partialGet = await sb(ben, `/invoices/${partial.id}`);
  assert.equal(partialGet.data.invoice.canEdit, false);
  assert.match(partialGet.data.invoice.editBlockedReason, /payment/i);

  const flying = await sentInvoice(c, [{ category: "board", description: "Board", quantity: 1, unitCents: 6000 }]);
  const bank = await call(eve, "/api/billing/methods", { body: { type: "bank", token: "btok_ok", holderName: "Eve Evans" } });
  // Guest card pay that stays pending is enough if we insert a pending row.
  await db.query(
    `insert into billing_payments (invoice_id, stable_id, channel, method, amount_cents, fee_cents, status, provider, test, idempotency_key)
     values ($1,$2,'card','{}',6000,0,'pending','test',true,$3)`,
    [flying.id, stable, "pending-" + flying.id],
  );
  const flyingGet = await sb(ben, `/invoices/${flying.id}`);
  assert.equal(flyingGet.data.invoice.canEdit, false);
  assert.match(flyingGet.data.invoice.editBlockedReason, /in progress/i);
  const flyingEdit = await sb(ben, `/invoices/${flying.id}`, {
    method: "PUT",
    body: editBody({ ...flying, updatedAt: flyingGet.data.invoice.updatedAt }, [{ category: "board", description: "Board", quantity: 1, unitCents: 6100 }]),
  });
  assert.equal(flyingEdit.status, 409);
  assert.equal(flyingEdit.data.code, "payment_in_progress");

  const cancelled = await sentInvoice(c, [{ category: "board", description: "Board", quantity: 1, unitCents: 2000 }]);
  assert.equal((await sb(ben, `/invoices/${cancelled.id}/void`, { body: {} })).status, 200);
  const voidGet = await sb(ben, `/invoices/${cancelled.id}`);
  assert.equal(voidGet.data.invoice.canEdit, false);
  assert.match(voidGet.data.invoice.editBlockedReason, /cancelled/i);

  const disputed = await sentInvoice(c, [{ category: "board", description: "Board", quantity: 1, unitCents: 7000 }]);
  const paidDispute = await sb(ben, `/invoices/${disputed.id}/payments`, { body: { channel: "offline", offlineKind: "cash", amountCents: 7000, key: key() } });
  assert.equal(paidDispute.status, 200, JSON.stringify(paidDispute.data));
  const payId = paidDispute.data.payment.id;
  await db.query(
    `insert into billing_disputes (payment_id, invoice_id, stable_id, provider, provider_ref, status, amount_cents, test)
     values ($1,$2,$3,'test',$4,'needs_response',7000,true)`,
    [payId, disputed.id, stable, "dp_" + disputed.id.slice(0, 8)],
  );
  const disputedGet = await sb(ben, `/invoices/${disputed.id}`);
  assert.equal(disputedGet.data.invoice.canEdit, false);
  assert.match(disputedGet.data.invoice.editBlockedReason, /disputed|payment|paid/i);
  void bank;
});

test("removing a billed charge frees it; a stale quote cannot pay the old total", async () => {
  const c = await client("Charge Client");
  const charge = await sb(ben, "/charges", { body: { clientId: c, category: "farrier", description: "Shoes", quantity: 1, unitCents: 1500, serviceOn: "2026-12-01" } });
  assert.equal(charge.status, 201, JSON.stringify(charge.data));
  const invoice = await sentInvoice(c, [
    { category: "farrier", description: "Shoes", quantity: 1, unitCents: 1500, chargeId: charge.data.charge.id },
    { category: "board", description: "Board", quantity: 1, unitCents: 9000 },
  ]);
  const billed = await db.query("select status from billing_charges where id=$1", [charge.data.charge.id]);
  assert.equal(billed.rows[0].status, "billed");
  const edited = await sb(ben, `/invoices/${invoice.id}`, {
    method: "PUT",
    body: editBody(invoice, [{ category: "board", description: "Board", quantity: 1, unitCents: 9000 }]),
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  const freed = await db.query("select status from billing_charges where id=$1", [charge.data.charge.id]);
  assert.equal(freed.rows[0].status, "unbilled");

  const quoted = await call(null, `/api/pay/${invoice.payToken}/quote`, { method: "POST", body: { type: "card", token: "tok_visa" } });
  assert.equal(quoted.status, 200, JSON.stringify(quoted.data));
  assert.equal(quoted.data.due, 9000);
  const again = await sb(ben, `/invoices/${invoice.id}`);
  const raised = await sb(ben, `/invoices/${invoice.id}`, {
    method: "PUT",
    body: editBody(again.data.invoice, [{ category: "board", description: "Board", quantity: 1, unitCents: 12000 }]),
  });
  assert.equal(raised.status, 200, JSON.stringify(raised.data));
  const stalePay = await call(null, `/api/pay/${invoice.payToken}/pay`, {
    body: {
      type: "card",
      token: "tok_visa",
      key: key(),
      acceptedTotalCents: quoted.data.totalCents,
      acceptedSurchargeCents: quoted.data.cardFeeCents,
      feeTermsVersion: quoted.data.feeTermsVersion,
    },
  });
  assert.ok([400, 409].includes(stalePay.status), JSON.stringify(stalePay.data));
  assert.ok(["invoice_changed", "fee_acceptance_required"].includes(stalePay.data.code), JSON.stringify(stalePay.data));
  const stillOpen = await sb(ben, `/invoices/${invoice.id}`);
  assert.equal(stillOpen.data.invoice.status, "open");
  assert.equal(stillOpen.data.invoice.total, 12000);
  const fresh = await withFeeAcceptance((path, options) => call(null, path, options), `/api/pay/${invoice.payToken}/quote`, {
    type: "card",
    token: "tok_visa",
    key: key(),
  });
  const paid = await call(null, `/api/pay/${invoice.payToken}/pay`, { body: fresh });
  assert.equal(paid.status, 200, JSON.stringify(paid.data));
  assert.equal(paid.data.paid, true);
});

test("an unchanged GET round-trip keeps charge, horse, service date, share, and imported lines", async () => {
  const c = await client("Round Client");
  const charge = await sb(ben, "/charges", {
    body: { clientId: c, horseId, category: "farrier", description: "Shoes", quantity: 1, unitCents: 1800, serviceOn: "2026-12-02" },
  });
  assert.equal(charge.status, 201, JSON.stringify(charge.data));
  const invoice = await sentInvoice(c, [
    {
      category: "farrier",
      description: "Shoes",
      quantity: 1,
      unitCents: 1800,
      horseId,
      serviceOn: "2026-12-02",
      shareBps: 5000,
      chargeId: charge.data.charge.id,
      taxable: true,
    },
  ], { taxRateBps: 500 });
  const got = await sb(ben, `/invoices/${invoice.id}`);
  assert.equal(got.status, 200);
  assert.equal(typeof got.data.invoice.updatedAt, "string");
  const line = got.data.invoice.lines[0];
  assert.equal(line.chargeId, charge.data.charge.id);
  assert.equal(line.horseId, horseId);
  assert.equal(line.serviceOn, "2026-12-02");
  assert.equal(line.shareBps, 5000);
  const round = await sb(ben, `/invoices/${invoice.id}`, {
    method: "PUT",
    body: {
      confirm: true,
      updatedAt: got.data.invoice.updatedAt,
      lines: linesFromGet(got.data.invoice),
      dueOn: got.data.invoice.dueOn,
      memo: got.data.invoice.memo,
    },
  });
  assert.equal(round.status, 200, JSON.stringify(round.data));
  assert.equal(round.data.invoice.total, got.data.invoice.total);
  assert.equal(round.data.invoice.tax, got.data.invoice.tax);
  assert.equal(round.data.invoice.lines[0].chargeId, charge.data.charge.id);
  assert.equal(round.data.invoice.lines[0].horseId, horseId);
  assert.equal(round.data.invoice.lines[0].serviceOn, "2026-12-02");
  assert.equal(round.data.invoice.lines[0].shareBps, 5000);
  const billed = await db.query("select status from billing_charges where id=$1", [charge.data.charge.id]);
  assert.equal(billed.rows[0].status, "billed");

  const imported = await db.query(
    `insert into billing_invoices (issuer, stable_id, kind, client_id, bill_to, status, number, subtotal_cents, total_cents, due_on, issued_at, memo)
     values ('stable',$1,'stable',$2,$3,'open','QB-88',2500,2500,'2026-12-20',now(),'Imported from QuickBooks. Not sent.') returning id`,
    [stable, c, { name: "Round Client" }],
  );
  await db.query(
    `insert into billing_invoice_lines (invoice_id, position, category, description, quantity, unit_cents, amount_cents, horse_id, horse_name, service_on)
     values ($1,0,'other','Imported QuickBooks balance',1,2500,2500,$2,'Night Owl','2026-12-01')`,
    [imported.rows[0].id, horseId],
  );
  const importedGet = await sb(ben, `/invoices/${imported.rows[0].id}`);
  assert.equal(importedGet.data.invoice.lines[0].horseId, horseId);
  assert.equal(importedGet.data.invoice.lines[0].serviceOn, "2026-12-01");
  const importedRound = await sb(ben, `/invoices/${imported.rows[0].id}`, {
    method: "PUT",
    body: {
      confirm: true,
      updatedAt: importedGet.data.invoice.updatedAt,
      lines: linesFromGet(importedGet.data.invoice),
      dueOn: importedGet.data.invoice.dueOn,
      memo: importedGet.data.invoice.memo,
    },
  });
  assert.equal(importedRound.status, 200, JSON.stringify(importedRound.data));
  assert.equal(importedRound.data.invoice.number, "QB-88");
  assert.equal(importedRound.data.invoice.total, 2500);
  assert.equal(importedRound.data.invoice.lines[0].description, "Imported QuickBooks balance");
  assert.equal(importedRound.data.invoice.lines[0].horseId, horseId);
  assert.equal(importedRound.data.invoice.lines[0].serviceOn, "2026-12-01");
});

test("unchanged debit, bank, and partial cash payments still succeed", async () => {
  const c = await client("Pay Client");
  const debit = await sentInvoice(c, [{ category: "board", description: "Board", quantity: 1, unitCents: 4500 }]);
  const debitPaid = await call(null, `/api/pay/${debit.payToken}/pay`, { body: { type: "card", token: "tok_visa_debit", key: key() } });
  assert.equal(debitPaid.status, 200, JSON.stringify(debitPaid.data));

  const bankInv = await sentInvoice(c, [{ category: "board", description: "Board", quantity: 1, unitCents: 4600 }]);
  const bankPaid = await call(null, `/api/pay/${bankInv.payToken}/pay`, { body: { type: "bank", token: "btok_ok", key: key() } });
  assert.ok([200, 202].includes(bankPaid.status), JSON.stringify(bankPaid.data));

  const partial = await sentInvoice(c, [{ category: "board", description: "Board", quantity: 1, unitCents: 8000 }]);
  const cash = await sb(ben, `/invoices/${partial.id}/payments`, { body: { channel: "offline", offlineKind: "cash", amountCents: 1000, key: key() } });
  assert.equal(cash.status, 200, JSON.stringify(cash.data));
  assert.equal(cash.data.invoice.status, "open");
  assert.equal(cash.data.invoice.due, 7000);
});

test("imported unpaid invoices can be edited; draft save is unchanged", async () => {
  const c = await client("Import Client");
  const inserted = await db.query(
    `insert into billing_invoices (issuer, stable_id, kind, client_id, bill_to, status, number, subtotal_cents, total_cents, due_on, issued_at, memo)
     values ('stable',$1,'stable',$2,$3,'open','QB-77',2500,2500,'2026-12-20',now(),'Imported from QuickBooks. Not sent.') returning id, updated_at`,
    [stable, c, { name: "Import Client" }],
  );
  const id = inserted.rows[0].id;
  await db.query(
    `insert into billing_invoice_lines (invoice_id, position, category, description, quantity, unit_cents, amount_cents)
     values ($1,0,'other','Imported QuickBooks balance',1,2500,2500)`,
    [id],
  );
  const got = await sb(ben, `/invoices/${id}`);
  assert.equal(got.data.invoice.canEdit, true);
  const edited = await sb(ben, `/invoices/${id}`, {
    method: "PUT",
    body: editBody(got.data.invoice, [{ category: "other", description: "Imported balance corrected", quantity: 1, unitCents: 2700 }], { memo: "Corrected import" }),
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  assert.equal(edited.data.invoice.number, "QB-77");
  assert.equal(edited.data.invoice.status, "open");
  assert.equal(edited.data.invoice.total, 2700);
  assert.equal(edited.data.invoice.memo, "Corrected import");

  const draft = await sb(ben, "/invoices", { body: { clientId: c, lines: [{ category: "other", description: "Draft", quantity: 1, unitCents: 1000 }] } });
  const saved = await sb(ben, `/invoices/${draft.data.invoice.id}`, {
    method: "PUT",
    body: { clientId: c, lines: [{ category: "other", description: "Draft saved", quantity: 1, unitCents: 1100 }] },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.invoice.lines[0].description, "Draft saved");
});
