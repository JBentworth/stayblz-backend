// Nomination pay, phase 1: the fill-and-mail kit, and a payment hook with no processor.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const zlib = require("node:zlib");
const { PDFDocument } = require("pdf-lib");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
delete process.env.FEATURE_NOMINATION_PAY;
delete process.env.NOMINATION_CHECKS;
delete process.env.NOMINATION_CHECK_FEE_CENTS;

const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { nominationPayOn, nominationChecksOn } = require("../dist/lib/features");
const { setNominationFormBytes } = require("../dist/lib/nominationKit");
const fill = require("../dist/lib/nominationFill");
const { nominationPaymentProvider, nominationCheckFeeCents } = require("../dist/lib/nominationPayProvider");

const owner = "a1111111-1111-4111-8111-111111111111";
const stranger = "b2222222-2222-4222-8222-222222222222";
const trainer = "d4444444-4444-4444-8444-444444444444";
const viewer = "e5555555-5555-4555-8555-555555555555";
const vet = "f6666666-6666-4666-8666-666666666666";
const admin = "a7777777-7777-4777-8777-777777777777";
const colt = "11111111-1111-4111-8111-111111111111";
const race = "44444444-4444-4444-8444-444444444444";
const payee = "55555555-5555-4555-8555-555555555555";
const deadline = "88888888-8888-4888-8888-888888888888";
const acroDoc = "99999999-9999-4999-8999-999999999999";
const flatDoc = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const junkDoc = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const draftDoc = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const facts = {
  ...fill.emptyFacts(),
  horseName: "Fast Colt",
  sire: "Dash Sire",
  dam: "Dash Dam",
  foalYear: "2024",
  color: "sorrel",
  sex: "colt",
  registrationNumber: "1234567",
  ownerName: "Ada Owner",
  ownerAddress: "Cypress, US",
  ownerPhone: "",
  ownerEmail: "owner@example.test",
};

let database;
let db;
let server;
let origin;
let tokens;
let files;

function pdfText(buf) {
  const raw = buf.toString("latin1");
  const parts = [];
  let start = 0;
  while (start < raw.length) {
    const at = raw.indexOf("stream", start);
    if (at < 0) break;
    let dataStart = at + "stream".length;
    if (raw[dataStart] === "\r") dataStart += 1;
    if (raw[dataStart] === "\n") dataStart += 1;
    const end = raw.indexOf("endstream", dataStart);
    if (end < 0) break;
    let slice = buf.subarray(dataStart, end);
    if (slice[slice.length - 1] === 10) slice = slice.subarray(0, slice.length - 1);
    if (slice[slice.length - 1] === 13) slice = slice.subarray(0, slice.length - 1);
    try {
      parts.push(zlib.inflateSync(slice).toString("latin1"));
    } catch {
      /* a stream that is not flate */
    }
    start = end + "endstream".length;
  }
  return parts.join("\n").replace(/<([0-9A-Fa-f\s]+)>/g, (token, hex) => {
    const clean = hex.replace(/\s/g, "");
    if (clean.length < 4 || clean.length % 2) return token;
    return Buffer.from(clean, "hex").toString("latin1");
  });
}

function session(id, email, role = "member") {
  return auth.createSession({ id, username: email, displayName: email, role, email });
}

async function call(path, token, options = {}) {
  const response = await fetch(origin + path, {
    method: options.method ?? "GET",
    headers: {
      ...(token ? { Authorization: "Bearer " + token } : {}),
      ...(options.body ? { "Content-Type": "application/json" } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

async function textPdf() {
  const pdf = await PDFDocument.create();
  pdf.addPage();
  return Buffer.from(await pdf.save());
}

async function formPdf() {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage();
  const form = pdf.getForm();
  form.createTextField("HorseName").addToPage(page, { x: 50, y: 700, width: 200, height: 18 });
  form.createTextField("cardNumber").addToPage(page, { x: 50, y: 660, width: 200, height: 18 });
  form.createTextField("ssn").addToPage(page, { x: 50, y: 620, width: 200, height: 18 });
  form.createTextField("signature").addToPage(page, { x: 50, y: 580, width: 200, height: 18 });
  return Buffer.from(await pdf.save());
}

function cover(payable) {
  return {
    payableTo: payable ? "Los Alamitos Quarter Horse Racing Association" : null,
    addressLines: payable ? ["4961 Katella Ave"] : [],
    payeeVerified: Boolean(payable),
    deadlineLabel: "Original nomination",
    dueOn: "2026-03-01",
    amountCents: 25000,
    certifiedMail: true,
    email: "forms@example.test",
    fax: "555-0100",
  };
}

before(async () => {
  delete process.env.FEATURE_NOMINATION_PAY;
  delete process.env.NOMINATION_CHECKS;
  delete process.env.NOMINATION_CHECK_FEE_CENTS;
  files = new Map([
    ["forms/acro.pdf", await formPdf()],
    ["forms/flat.pdf", await textPdf()],
    ["forms/junk.pdf", Buffer.from("this is not a pdf")],
    ["forms/draft.pdf", await textPdf()],
  ]);
  setNominationFormBytes(async (path) => files.get(path) ?? null);
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, email] of [
    [owner, "owner@example.test"],
    [stranger, "stranger@example.test"],
    [trainer, "trainer@example.test"],
    [viewer, "viewer@example.test"],
    [vet, "vet@example.test"],
    [admin, "admin@example.test"],
  ]) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
    await db.query("select public.ensure_account($1)", [id]);
  }
  await db.query("update accounts set first_name = 'Ada', last_name = 'Owner' where id = $1", [owner]);
  await db.query(
    `insert into owner_horses (id, owner_id, name, breed, sex, foaled_year, sire, dam, color, registration_number)
     values ($1, $2, 'Fast Colt', 'Quarter Horse', 'colt', 2024, 'Dash Sire', 'Dash Dam', 'sorrel', '1234567')`,
    [colt, owner],
  );
  for (const [id, type, access] of [
    [trainer, "trainer", "edit_records"],
    [viewer, "trainer", "view"],
    [vet, "vet", "edit_records"],
  ]) {
    await db.query(
      `insert into care_providers (horse_id, provider_type, account_id, access, status, created_by, accepted_at)
       values ($1, $2, $3, $4, 'active', $5, now())`,
      [colt, type, id, access, owner],
    );
  }
  await db.query(
    `insert into nomination_payees (id, name, payable_to, address_line1, city, state, zip, email, status, certified_recommended)
     values ($1, 'Los Alamitos', 'Los Alamitos Quarter Horse Racing Association', '4961 Katella Ave', 'Cypress', 'CA', '90630', 'forms@example.test', 'verified', true)`,
    [payee],
  );
  await db.query(
    `insert into nomination_races (id, name, year, payee_id, status, source_kind, source_url, last_verified_on)
     values ($1, 'Two Year Old', 2026, $2, 'published', 'official', 'https://example.com/two-year-old', '2026-01-15')`,
    [race, payee],
  );
  await db.query(
    `insert into nomination_deadlines (id, race_id, kind, label, due_on, amount_cents, verification, status, source_kind, source_url, last_verified_on)
     values ($1, $2, 'original_nomination', 'Original nomination', '2027-06-01', 25000, 'verified', 'published', 'official', 'https://example.com/two-year-old', '2026-01-15')`,
    [deadline, race],
  );
  const sha = "ab".repeat(32);
  for (const [id, path, verified] of [
    [acroDoc, "forms/acro.pdf", true],
    [flatDoc, "forms/flat.pdf", true],
    [junkDoc, "forms/junk.pdf", true],
    [draftDoc, "forms/draft.pdf", false],
  ]) {
    const size = files.get(path).length;
    await db.query(
      `insert into nomination_documents
        (id, race_id, title, kind, storage_path, content_type, byte_size, sha256, verified_by, verified_at)
       values ($1, $2, 'Official form', 'nomination_form', $3, 'application/pdf', $4, $5, $6, case when $7 then now() else null end)`,
      [id, race, path, size, sha, owner, verified],
    );
  }

  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  tokens = {
    owner: session(owner, "owner@example.test"),
    stranger: session(stranger, "stranger@example.test"),
    trainer: session(trainer, "trainer@example.test"),
    viewer: session(viewer, "viewer@example.test"),
    vet: session(vet, "vet@example.test"),
    admin: session(admin, "admin@example.test", "admin"),
  };

  const kitPath = `/api/nominations/races/${race}/kit?horseId=${colt}&documentId=${acroDoc}`;
  assert.equal((await call(kitPath)).status, 401);
  assert.equal((await call(kitPath, tokens.owner)).status, 404);
  assert.equal((await call(`/api/nominations/filled-forms/${acroDoc}/payments`, tokens.owner, { method: "POST", body: {} })).status, 404);
  assert.equal(nominationPayOn(), false);
  assert.equal(nominationChecksOn(), false);
  assert.equal((await call("/api/features")).data.nominationPay, false);
  assert.equal((await call("/api/features")).data.nominationChecks, false);
  process.env.FEATURE_NOMINATION_PAY = "ON";
  process.env.NOMINATION_CHECKS = "ON";
  assert.equal(nominationPayOn(), false);
  assert.equal(nominationChecksOn(), false);
  process.env.FEATURE_NOMINATION_PAY = "on";
  process.env.NOMINATION_CHECKS = "on";
});

after(async () => {
  setNominationFormBytes(null);
  delete process.env.FEATURE_NOMINATION_PAY;
  delete process.env.NOMINATION_CHECKS;
  delete process.env.NOMINATION_CHECK_FEE_CENTS;
  for (const token of Object.values(tokens ?? {})) auth.destroySession(token);
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

test("card, tax, and signature fields are never taken from stored facts", () => {
  assert.equal(nominationPaymentProvider(), null);
  assert.equal(fill.isBlockedField("cardNumber"), true);
  assert.equal(fill.isBlockedField("ssn"), true);
  assert.equal(fill.isBlockedField("signature"), true);
  assert.equal(fill.factFor("cardNumber", { ...facts, cardNumber: "4111111111111111" }), "");
  assert.equal(fill.factFor("horseName", facts), "Fast Colt");
  assert.throws(() => fill.parseFieldMap({ fields: [{ key: "cardNumber", acroName: "cardNumber" }] }));
  assert.throws(() => fill.parseFieldMap({ fields: [{ key: "horseName", acroName: "ssn" }] }));
});

test("acroform fill, overlay, and a broken file all produce a kit", async () => {
  const acro = await fill.buildKit({
    original: files.get("forms/acro.pdf"),
    facts,
    template: { strategy: "acroform", fields: [{ key: "horseName", acroName: "HorseName" }, { key: "horseName", acroName: "cardNumber" }], mailMethod: "certified", contactEmail: "forms@example.test", contactFax: "555-0100" },
    cover: cover(true),
    signaturePng: PNG,
  });
  assert.equal(acro.strategy, "acroform");
  const acroText = pdfText(acro.pdf);
  assert.match(acroText, /Fast Colt/);
  assert.match(acroText, /Signed for this form only/);
  assert.equal(acroText.includes("4111111111111111"), false);
  assert.match(acroText, /Make check payable to: Los Alamitos/);

  const overlay = await fill.buildKit({
    original: files.get("forms/flat.pdf"),
    facts,
    template: { strategy: "overlay", fields: [{ key: "horseName", page: 0, x: 72, y: 700 }], mailMethod: "", contactEmail: "", contactFax: "" },
    cover: cover(true),
    signaturePng: PNG,
  });
  assert.equal(overlay.strategy, "overlay");
  assert.match(pdfText(overlay.pdf), /Fast Colt/);

  const broken = await fill.buildKit({
    original: files.get("forms/junk.pdf"),
    facts,
    template: { strategy: "acroform", fields: [{ key: "horseName", acroName: "HorseName" }], mailMethod: "mail", contactEmail: "", contactFax: "" },
    cover: cover(false),
    signaturePng: PNG,
  });
  assert.equal(broken.strategy, "sheet");
  const text = pdfText(broken.pdf);
  assert.match(text, /Nomination details/);
  assert.match(text, /Fast Colt/);
  assert.match(text, /after the payee record is verified/);
  assert.equal(text.includes("Los Alamitos Quarter Horse Racing Association"), false);
  assert.match(text, /Signed for this form only/);
});

test("only someone who can edit the horse can preview or print a kit", async () => {
  const preview = `/api/nominations/races/${race}/kit?horseId=${colt}&documentId=${acroDoc}&deadlineId=${deadline}`;
  assert.equal((await call(preview, tokens.stranger)).status, 404);
  assert.equal((await call(preview, tokens.vet)).status, 403);
  assert.equal((await call(preview, tokens.viewer)).status, 403);
  const ownerPreview = await call(preview, tokens.owner);
  assert.equal(ownerPreview.status, 200);
  assert.equal(ownerPreview.data.facts.horseName, "Fast Colt");
  assert.equal(ownerPreview.data.facts.sire, "Dash Sire");
  assert.equal(ownerPreview.data.facts.ownerName, "Ada Owner");
  assert.equal(ownerPreview.data.facts.ownerEmail, "owner@example.test");
  assert.equal(ownerPreview.data.cover.payableTo, "Los Alamitos Quarter Horse Racing Association");
  assert.equal(ownerPreview.data.cover.amountCents, 25000);
  assert.equal(ownerPreview.data.cover.certifiedMail, true);
  assert.deepEqual(ownerPreview.data.blocked, ["cardNumber", "ssn", "taxId", "signature"]);
  assert.equal((await call(preview, tokens.trainer)).status, 200);
  assert.equal((await call(`/api/nominations/races/${race}/kit?horseId=${colt}&documentId=${draftDoc}`, tokens.owner)).status, 404);

  const blocked = await call(`/api/admin/nominations/templates`, tokens.admin, {
    method: "POST",
    body: { documentId: acroDoc, strategy: "acroform", fieldMap: { fields: [{ key: "horseName", acroName: "cardNumber" }] } },
  });
  assert.equal(blocked.status, 400);
  assert.equal((await call("/api/admin/nominations/templates", tokens.owner, { method: "POST", body: { documentId: acroDoc } })).status, 403);

  const saved = await call("/api/admin/nominations/templates", tokens.admin, {
    method: "POST",
    body: {
      documentId: acroDoc,
      strategy: "acroform",
      mailMethod: "certified",
      contactEmail: "forms@example.test",
      contactFax: "555-0100",
      fieldMap: { fields: [{ key: "horseName", acroName: "HorseName" }] },
    },
  });
  assert.equal(saved.status, 201);
  const fields = await call(`/api/admin/nominations/templates/${saved.data.template.id}/fields`, tokens.admin);
  assert.equal(fields.status, 200);
  assert.ok(fields.data.fields.includes("HorseName"));
  assert.ok(fields.data.fields.includes("cardNumber"));

  const printed = await call(`/api/nominations/races/${race}/kit`, tokens.owner, {
    method: "POST",
    body: { horseId: colt, documentId: acroDoc, deadlineId: deadline, signaturePng: PNG.toString("base64") },
  });
  assert.equal(printed.status, 201);
  assert.equal(printed.data.filledForm.strategy, "acroform");
  const pdf = Buffer.from(printed.data.pdfBase64, "base64");
  const printedText = pdfText(pdf);
  assert.match(printedText, /Fast Colt/);
  assert.equal(printedText.includes("4111111111111111"), false);
  const stored = await db.query("select * from nomination_filled_forms where id = $1", [printed.data.filledForm.id]);
  const savedRow = JSON.stringify(stored.rows[0]);
  assert.equal(savedRow.includes(PNG.toString("base64")), false);
  assert.equal(savedRow.toLowerCase().includes("signature"), false);
  const columns = await db.query(
    "select column_name from information_schema.columns where table_name = 'nomination_filled_forms'",
  );
  assert.equal(columns.rows.some((row) => /signature|card|ssn/i.test(row.column_name)), false);
});

test("details typed on Review are printed on the kit and never saved to a profile", async () => {
  const forms = async () => Number((await db.query("select count(*)::int as n from nomination_filled_forms")).rows[0].n);
  const horse = async () => (await db.query("select name, sire, color, registration_number from owner_horses where id = $1", [colt])).rows[0];
  const print = (typed) =>
    call(`/api/nominations/races/${race}/kit`, tokens.owner, {
      method: "POST",
      body: { horseId: colt, documentId: flatDoc, deadlineId: deadline, signaturePng: PNG.toString("base64"), facts: typed },
    });
  const horseBefore = await horse();
  const formsBefore = await forms();

  const printed = await print({ sire: "Typed Sire", color: "", ownerPhone: "555-0142", ownerAddress: "12 Example Rd, Cypress, CA 90630", cardNumber: "ignored key" });
  assert.equal(printed.status, 201);
  const text = pdfText(Buffer.from(printed.data.pdfBase64, "base64"));
  assert.match(text, /Horse: Fast Colt/, "a detail nobody changed comes from the profile");
  assert.match(text, /Sire: Typed Sire/);
  assert.equal(text.includes("Dash Sire"), false);
  assert.equal(text.includes("sorrel"), false, "a cleared detail is left blank");
  assert.match(text, /Phone: 555-0142/);
  assert.match(text, /Address: 12 Example Rd, Cypress, CA 90630/);
  assert.equal(text.includes("ignored key"), false);
  assert.deepEqual(await horse(), horseBefore);
  assert.equal(await forms(), formsBefore + 1);

  for (const typed of [{ registrationNumber: "123-45-6789" }, { registrationNumber: "4111 1111 1111 1111" }, { sire: "x".repeat(91) }, { sire: "\u99ac" }]) {
    assert.equal((await print(typed)).status, 400, JSON.stringify(typed));
  }
  assert.equal(await forms(), formsBefore + 1, "a refused detail makes no kit");
});

test("the payment hook records the fee from config and calls no processor", async () => {
  delete process.env.NOMINATION_CHECK_FEE_CENTS;
  assert.equal(nominationCheckFeeCents(), null);
  process.env.NOMINATION_CHECK_FEE_CENTS = "900";
  assert.equal(nominationCheckFeeCents(), 900);
  process.env.NOMINATION_CHECK_FEE_CENTS = "nope";
  assert.equal(nominationCheckFeeCents(), null);
  delete process.env.NOMINATION_CHECK_FEE_CENTS;
  const printed = await call(`/api/nominations/races/${race}/kit`, tokens.owner, {
    method: "POST",
    body: { horseId: colt, documentId: flatDoc, deadlineId: deadline, signaturePng: "data:image/png;base64," + PNG.toString("base64") },
  });
  assert.equal(printed.status, 201);
  const formId = printed.data.filledForm.id;
  const leaked = await call(`/api/nominations/filled-forms/${formId}/payments`, tokens.owner, {
    method: "POST",
    body: { cardNumber: "4111111111111111", amountCents: 1 },
  });
  assert.equal(leaked.status, 400);
  const open = await call(`/api/nominations/filled-forms/${formId}/payments`, tokens.owner, {
    method: "POST",
    body: { amountCents: 1, stayblzFeeCents: 50 },
  });
  assert.equal(open.status, 201);
  assert.equal(open.data.payment.status, "unstarted");
  assert.equal(open.data.payment.provider, null);
  assert.equal(open.data.payment.providerRef, null);
  assert.equal(open.data.payment.amountCents, 25000);
  assert.equal(open.data.payment.providerCostCents, null);
  assert.equal(open.data.payment.stayblzFeeCents, null);
  assert.equal(open.data.payment.currency, "usd");

  process.env.NOMINATION_CHECK_FEE_CENTS = "900";
  const priced = await call(`/api/nominations/filled-forms/${formId}/payments`, tokens.owner, { method: "POST", body: {} });
  assert.equal(priced.status, 201);
  assert.equal(priced.data.payment.stayblzFeeCents, 900);
  assert.equal(priced.data.payment.amountCents, 25000);
  const read = await call(`/api/nominations/payments/${priced.data.payment.id}`, tokens.owner);
  assert.equal(read.status, 200);
  assert.equal(read.data.payment.stayblzFeeCents, 900);
  assert.equal((await call(`/api/nominations/payments/${priced.data.payment.id}`, tokens.stranger)).status, 404);
  assert.equal((await call(`/api/nominations/payments/${priced.data.payment.id}`, tokens.vet)).status, 403);
  const hook = await call("/api/nominations/payments/webhook", tokens.owner, { method: "POST", body: { ok: true } });
  assert.equal(hook.status, 404);
  assert.equal(hook.data.code, "no_provider");
  const columns = await db.query("select column_name from information_schema.columns where table_name = 'nomination_payments'");
  for (const name of ["amount_cents", "provider_cost_cents", "stayblz_fee_cents", "currency"]) {
    assert.ok(columns.rows.some((row) => row.column_name === name));
  }
});

test("a passed deadline or a race that already ran cannot start a payment", async () => {
  await db.query("update nomination_deadlines set due_on = '2026-01-01' where id = $1", [deadline]);
  const passed = await call(`/api/nominations/filled-forms/${(await db.query("select id from nomination_filled_forms limit 1")).rows[0].id}/payments`, tokens.owner, {
    method: "POST",
    body: {},
  });
  assert.equal(passed.status, 409, JSON.stringify(passed.data));
  assert.equal(passed.data.code, "deadline_passed");
  await db.query("update nomination_deadlines set due_on = '2027-06-01' where id = $1", [deadline]);
  await db.query("update nomination_races set race_date_end = '2026-08-15' where id = $1", [race]);
  const ran = await call(`/api/nominations/filled-forms/${(await db.query("select id from nomination_filled_forms limit 1")).rows[0].id}/payments`, tokens.owner, {
    method: "POST",
    body: {},
  });
  assert.equal(ran.status, 409, JSON.stringify(ran.data));
  assert.equal(ran.data.code, "race_ran");
  await db.query("update nomination_races set race_date_end = null where id = $1", [race]);
});
