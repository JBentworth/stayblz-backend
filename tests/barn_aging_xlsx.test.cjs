const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
delete process.env.FEATURE_AI_COLLECTIONS;

const math = require("../dist/lib/collectionsMath");
const { agingReportFrom } = require("../dist/lib/barnAging");
const { buildXlsx, excelSerial } = require("../dist/lib/simpleXlsx");
const { agingSheets, invoiceSheet, paymentSheet, exportFileName } = require("../dist/lib/barnBillingExport");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";
const dan = "d4444444-4444-4444-8444-444444444444";
const clientA = "c3333333-3333-4333-8333-333333333333";
const clientB = "d3333333-3333-4333-8333-333333333333";
const clientC = "e3333333-3333-4333-8333-333333333333";
let database, db, server, origin, token, other, member, stableA, stableB;

const invoice = (over = {}) => ({
  id: "i1",
  stableId: "stable-a",
  number: "BR-1",
  clientId: "ada",
  clientName: "Ada",
  status: "open",
  totalCents: 10000,
  paidCents: 0,
  dueOn: "2026-12-01",
  source: null,
  held: false,
  payPath: "/pay/abc",
  ...over,
});

function xlsxText(buffer) {
  return Buffer.from(buffer).toString("utf8");
}

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2), ($3, $4), ($5, $6)", [ann, "ann@example.test", ben, "ben@example.test", dan, "dan@example.test"]);
  await db.query("update accounts set email='ann@example.test', first_name='Ann', last_name='Archer' where id=$1", [ann]);
  await db.query("update accounts set email='ben@example.test', first_name='Ben', last_name='Bishop' where id=$1", [ben]);
  await db.query("update accounts set email='dan@example.test', first_name='Dan', last_name='Diaz' where id=$1", [dan]);
  stableA = (await db.query("insert into member_stables(name, owner_id) values ('Barn A', $1) returning id", [ann])).rows[0].id;
  stableB = (await db.query("insert into member_stables(name, owner_id) values ('Barn B', $1) returning id", [ben])).rows[0].id;
  await db.query("insert into stable_memberships(stable_id, user_id, display_name, role) values ($1, $2, 'Ann Archer', 'owner'), ($1, $3, 'Dan Diaz', 'member')", [stableA, ann, dan]);
  await db.query("insert into stable_memberships(stable_id, user_id, display_name, role) values ($1, $2, 'Ben Bishop', 'owner')", [stableB, ben]);
  await db.query("insert into billing_clients(id, stable_id, name, email) values ($1, $2, 'Ada', 'ada@example.test'), ($3, $2, 'Cy', 'cy@example.test'), ($4, $5, 'Bea', 'bea@example.test')", [clientA, stableA, clientC, clientB, stableB]);
  const today = math.denverToday();
  const shift = (days) => {
    const date = new Date(`${today}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
  };
  await db.query(
    `insert into billing_invoices (issuer, stable_id, kind, status, number, client_id, total_cents, amount_paid_cents, due_on, issued_at, bill_to)
     values ('stable', $1, 'stable', 'open', 'A-NOW', $2, 25000, 0, $6, $9, '{"name":"Ada","email":"ada@example.test"}'),
            ('stable', $1, 'stable', 'open', 'A-OLD', $3, 100000, 20000, $7, $9, '{"name":"Cy","email":"cy@example.test"}'),
            ('stable', $1, 'stable', 'paid', 'A-PAID', $2, 8000, 8000, $6, $9, '{"name":"Ada"}'),
            ('stable', $1, 'stable', 'draft', 'A-DRAFT', $2, 5000, 0, $6, $9, '{"name":"Ada"}'),
            ('stable', $4, 'stable', 'open', 'B-1', $5, 900000, 0, $8, $9, '{"name":"Bea","email":"bea@example.test"}')`,
    [stableA, clientA, clientC, stableB, clientB, shift(5), shift(-95), shift(-40), `${today}T12:00:00Z`],
  );
  token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  other = auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" });
  member = auth.createSession({ id: dan, username: "dan@example.test", displayName: "Dan Diaz", role: "member", email: "dan@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(token);
  auth.destroySession(other);
  auth.destroySession(member);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { who = token, stable, raw = false } = {}) {
  const response = await fetch(origin + path, {
    headers: {
      Authorization: "Bearer " + who,
      ...(stable ? { "X-Stayblz-Stable": stable } : {}),
    },
  });
  if (raw) {
    const buffer = Buffer.from(await response.arrayBuffer());
    return { status: response.status, buffer, headers: response.headers };
  }
  const data = await response.json().catch(() => null);
  return { status: response.status, data, headers: response.headers };
}

test("aging report groups by client with the same buckets as collections math", () => {
  const today = "2026-12-17";
  const rows = [
    invoice({ id: "cur", dueOn: "2026-12-20", totalCents: 1000, clientId: "ada", clientName: "Ada" }),
    invoice({ id: "late", dueOn: "2026-08-01", totalCents: 5000, clientId: "ada", clientName: "Ada", number: "BR-2" }),
    invoice({ id: "mid", dueOn: "2026-11-01", totalCents: 3000, clientId: "cy", clientName: "Cy" }),
    invoice({ id: "paid", status: "paid", paidCents: 8000, totalCents: 8000, clientId: "ada" }),
    invoice({ id: "draft", status: "draft", totalCents: 4000, clientId: "bea", clientName: "Bea" }),
  ];
  const report = agingReportFrom(rows, today);
  const totals = math.aging(rows, today);
  assert.equal(report.asOf, today);
  assert.equal(report.timeZone, "America/Denver");
  assert.deepEqual(report.buckets, totals.buckets);
  assert.equal(report.outstandingCents, totals.outstanding);
  assert.equal(report.clients[0].clientId, "ada");
  assert.equal(report.clients[0].oldestDays, math.daysOverdue("2026-08-01", today));
  assert.equal(report.clients[0].invoices[0].number, "BR-2");
  assert.equal(report.clients[0].buckets.d90, 5000);
  assert.equal(report.clients[0].buckets.current, 1000);
  assert.equal(report.clients.some((row) => row.clientName === "Bea"), false);
});

test("xlsx aging, invoices, and payments use bold headers, currency, and date cells", () => {
  assert.equal(excelSerial("2027-01-01"), 46388);
  const report = agingReportFrom(
    [invoice({ dueOn: "2026-08-01", totalCents: 12345, clientName: "Ada" })],
    "2026-12-17",
  );
  const agingFile = xlsxText(buildXlsx(agingSheets(report)));
  assert.match(agingFile, /<b\/>/);
  assert.match(agingFile, /numFmtId="165"/);
  assert.match(agingFile, /numFmtId="164"/);
  assert.match(agingFile, /s="1"/);
  assert.match(agingFile, /s="3"/);
  assert.match(agingFile, /<v>123.45<\/v>/);
  assert.match(agingFile, new RegExp(`<v>${excelSerial("2026-12-17")}</v>`));
  const invoices = xlsxText(buildXlsx([invoiceSheet([{
    number: "BR-1",
    status: "open",
    billTo: { name: "Ada", email: "ada@example.test" },
    issuedAt: "2026-12-01T15:00:00Z",
    dueOn: "2026-12-16",
    total: 5000,
    paid: 1000,
    refunded: 0,
  }])]));
  assert.match(invoices, /s="1"/);
  assert.match(invoices, /<v>50<\/v>/);
  assert.match(invoices, new RegExp(`<v>${excelSerial("2026-12-01")}</v>`));
  const payments = xlsxText(buildXlsx([paymentSheet([{
    createdAt: "2026-12-02T08:00:00Z",
    invoiceNumber: "BR-1",
    client: "Ada",
    clientEmail: "ada@example.test",
    channel: "offline",
    method: {},
    offlineKind: "cash",
    reference: "till",
    amount: 2500,
    fee: 0,
    net: 2500,
    refunded: 0,
    status: "succeeded",
    test: true,
  }])]));
  assert.match(payments, /<v>25<\/v>/);
  assert.match(payments, new RegExp(`<v>${excelSerial("2026-12-02")}</v>`));
  assert.equal(exportFileName("Barn A", "aging", "2027-01-01", "xlsx"), "Barn-A-aging-2027-01-01.xlsx");
});

test("aging and Excel stay on the active barn, match CSV roles, and do not write invoices", async () => {
  const beforeCount = (await db.query("select count(*)::int as n from billing_invoices")).rows[0].n;
  const beforePaid = (await db.query("select amount_paid_cents, status, updated_at from billing_invoices where number='A-OLD'")).rows[0];
  const aging = await call("/api/workspace/billing/aging", { stable: stableA });
  assert.equal(aging.status, 200, JSON.stringify(aging.data));
  assert.equal(aging.data.timeZone, "America/Denver");
  assert.equal(aging.data.asOf, math.denverToday());
  assert.equal(aging.data.outstandingCents, 105000);
  assert.equal(aging.data.clientCount, 2);
  assert.equal(aging.data.clients[0].clientName, "Cy");
  assert.equal(aging.data.clients[0].invoices[0].number, "A-OLD");
  assert.equal(aging.data.clients.some((row) => row.clientName === "Bea"), false);
  assert.equal(aging.data.buckets.current, 25000);
  assert.equal(aging.data.buckets.d90, 80000);
  const memberAging = await call("/api/workspace/billing/aging", { stable: stableA, who: member });
  assert.equal(memberAging.status, 403);
  const otherBarn = await call("/api/workspace/billing/aging", { stable: stableB, who: token });
  assert.equal(otherBarn.status, 403);
  const csv = await call("/api/workspace/billing/export.csv?kind=invoices", { stable: stableA });
  assert.equal(csv.status, 200);
  const xlsx = await call("/api/workspace/billing/export.xlsx?kind=aging", { stable: stableA, raw: true });
  assert.equal(xlsx.status, 200);
  assert.equal(xlsx.buffer.subarray(0, 2).toString(), "PK");
  assert.match(xlsx.headers.get("content-disposition"), /Barn-A-aging-\d{4}-\d{2}-\d{2}\.xlsx/);
  assert.match(xlsx.headers.get("content-type"), /spreadsheetml/);
  const invoicesXlsx = await call("/api/workspace/billing/export.xlsx?kind=invoices", { stable: stableA, raw: true });
  assert.equal(invoicesXlsx.status, 200);
  assert.match(invoicesXlsx.headers.get("content-disposition"), /Barn-A-invoices-/);
  const invoiceXml = xlsxText(invoicesXlsx.buffer);
  assert.match(invoiceXml, /A-NOW/);
  assert.equal(invoiceXml.includes("B-1"), false);
  assert.equal(invoiceXml.includes("A-DRAFT"), false);
  const paymentsXlsx = await call("/api/workspace/billing/export.xlsx?kind=payments", { stable: stableA, raw: true });
  assert.equal(paymentsXlsx.status, 200);
  assert.match(paymentsXlsx.headers.get("content-disposition"), /Barn-A-payments-/);
  assert.equal((await call("/api/workspace/billing/export.xlsx?kind=invoices", { stable: stableA, who: member, raw: true })).status, 403);
  const afterCount = (await db.query("select count(*)::int as n from billing_invoices")).rows[0].n;
  const afterPaid = (await db.query("select amount_paid_cents, status, updated_at from billing_invoices where number='A-OLD'")).rows[0];
  assert.equal(afterCount, beforeCount);
  assert.equal(afterPaid.amount_paid_cents, beforePaid.amount_paid_cents);
  assert.equal(afterPaid.status, beforePaid.status);
});
