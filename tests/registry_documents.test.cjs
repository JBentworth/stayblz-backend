// Registry Document Center. Real SQL. The AQHA PDFs in the repo are filled, never flattened.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { r2Storage } = require("../dist/lib/r2Storage");
const { PDFDocument } = require("pdf-lib");
const { acroformNames, pdfMap, fillRegistryPdf } = require("../dist/lib/registryPdf");
const { documentsForHorseBreed } = require("../dist/lib/registryCatalog");
r2Storage.isConfigured = () => false;

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
let database, server, origin, tokens;

/** UTC calendar day, matching registryDocuments `expiring()`. */
function utcDaysFromToday(days) {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

before(async () => {
  database = await installDatabase(supabase);
  await database.db.query("insert into auth.users(id, email) values ($1, $2), ($3, $4)", [ann, "ann@example.test", ben, "ben@example.test"]);
  await database.db.query("update accounts set email=$2, first_name='Ann', last_name='Archer', city='Amarillo' where id=$1", [ann, "ann@example.test"]);
  await database.db.query("update accounts set email=$2, first_name='Ben', last_name='Bishop' where id=$1", [ben, "ben@example.test"]);
  const files = new Map();
  Object.defineProperty(supabase, "storage", {
    configurable: true,
    value: { from: () => ({
      async upload(path, body, { contentType }) {
        files.set(path, { body: Buffer.from(body), type: contentType });
        return { data: { path }, error: null };
      },
      async download(path) {
        const file = files.get(path);
        if (!file) return { data: null, error: { message: "Object not found" } };
        return { data: new Blob([file.body], { type: file.type }), error: null };
      },
      async remove() { return { data: [], error: null }; },
    }) },
  });
  tokens = {
    [ann]: auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" }),
    [ben]: auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" }),
  };
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(async () => {
  delete supabase.storage;
  for (const token of Object.values(tokens)) auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(user, path, { body, raw, type, method } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body || raw ? "POST" : "GET"),
    headers: {
      ...(user ? { Authorization: "Bearer " + tokens[user] } : {}),
      ...(raw ? { "Content-Type": type } : { "Content-Type": "application/json" }),
    },
    ...(raw ? { body: raw } : body ? { body: JSON.stringify(body) } : {}),
  });
  const buf = Buffer.from(await response.arrayBuffer());
  let data = null;
  try { data = JSON.parse(buf.toString()); } catch { /* pdf */ }
  return { status: response.status, data, buf };
}

async function horse(owner, fields) {
  const created = await call(owner, "/api/community/horses", {
    body: { name: "Test Horse", breed: "Quarter Horse", foaledYear: 2020, sex: "mare", color: "sorrel", sire: "Easy Jet", dam: "Public Dam", status: "racing", visibility: "members", ...fields },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  return created.data.horse.id;
}

test("every mapped AcroForm name exists, and a fill leaves dates, signatures, and card boxes blank", async () => {
  const keys = ["aqha_registration_application", "aqha_transfer_report", "aqha_horse_name_change", "aqha_stallion_breeding_report", "aqha_duplicate_certificate", "aqha_corrected_certificate", "aqha_registration_lease_form", "aqha_embryo_transfer_enrollment"];
  for (const key of keys) {
    const names = new Set(await acroformNames(key));
    const map = pdfMap(key);
    for (const row of [...map.text, ...map.checks]) {
      assert.equal(names.has(row.acroform), true, `${key} ${row.acroform}`);
      assert.equal(/signature|card number|cardholder|exp date|ssn|billing zip/i.test(row.acroform), false, row.acroform);
    }
  }
  const filled = await fillRegistryPdf("aqha_transfer_report", {
    "horse.name": "FAKE HORSE",
    "horse.registration_number": "1234567",
    "owner.full_name": "Ann Archer",
    proposed_names: "",
  }, []);
  const pdf = await PDFDocument.load(filled);
  const form = pdf.getForm();
  assert.ok(form.getFields().length > 10, "the form stays editable");
  assert.equal(form.getTextField("HORSE NAME").getText(), "FAKE HORSE");
  assert.equal(form.getTextField("CARD NUMBER").getText() ?? "", "");
  assert.equal(form.getCheckBox("100 RUSH FEE for expedited service").isChecked(), false);
  const date = form.getTextField("DATE POSESSION OF HORSE ACTUALLY CHANGED MMDDYYYY").getText() ?? "";
  assert.equal(date, "");
});

test("Quarter Horses see only AQHA documents and Thoroughbreds never see embryo or frozen-semen forms", async () => {
  const qh = documentsForHorseBreed("Quarter Horse");
  const tb = documentsForHorseBreed("Thoroughbred");
  assert.equal(qh.length, 31);
  assert.equal(tb.length, 21);
  assert.ok(qh.every((doc) => doc.registry === "AQHA" && doc.breed === "Quarter Horse"));
  assert.ok(tb.every((doc) => doc.breed === "Thoroughbred"));
  assert.equal(tb.some((doc) => /embryo|frozen semen|artificial insemination/i.test(doc.title + doc.category + doc.key)), false);
  assert.equal(documentsForHorseBreed("").length, 0);

  const id = await horse(ann);
  const blank = await database.db.query("update owner_horses set breed='' where id=$1 returning id", [id]);
  assert.equal(blank.rowCount, 1);
  const needed = await call(ann, `/api/my-horses/${id}/registry-documents`);
  assert.equal(needed.status, 422);
  assert.equal(needed.data.code, "breed_required");
  await database.db.query("update owner_horses set breed='Quarter Horse' where id=$1", [id]);
  const docs = await call(ann, `/api/my-horses/${id}/registry-documents`);
  assert.equal(docs.status, 200, JSON.stringify(docs.data));
  const flat = docs.data.groups.flatMap((group) => group.documents);
  assert.equal(flat.length, 31);
  assert.ok(flat.every((doc) => doc.fees.length === 0 ? doc.feeNote === "Check current fee" : doc.fees.every((fee) => fee.sourceUrl && fee.verifiedOn === "2026-12-12")));
  const transfer = flat.find((doc) => doc.key === "aqha_transfer_report");
  assert.equal(transfer.submission.methods.some((method) => method.type === "email"), false);
  assert.ok(transfer.submission.methods.some((method) => method.type === "mail" && /original Certificate/.test(method.notes)));
  assert.match(transfer.submission.steps.join(" "), /Mail to AQHA/);
  const expectedEmail = {
    aqha_registration_application: "registration@aqha.org",
    aqha_stallion_breeding_report: "sbr@aqha.org",
    aqha_corrected_certificate: "registration@aqha.org",
    aqha_international_registration_application: "internationalreg@aqha.org",
    aqha_dna_identity_form: "registration@aqha.org",
    aqha_brazilian_foal_registration_permit: "international@aqha.org",
  };
  for (const [key, address] of Object.entries(expectedEmail)) {
    const doc = flat.find((item) => item.key === key);
    const email = doc.submission.methods.find((method) => method.type === "email");
    assert.equal(email.to, address, key);
    const link = new URL(email.mailto);
    assert.equal(link.protocol, "mailto:");
    assert.deepEqual([...link.searchParams.keys()], ["subject"]);
    assert.match(link.searchParams.get("subject"), /Test Horse/);
    assert.match(link.searchParams.get("subject"), new RegExp(doc.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    const host = new URL(email.sourceUrl).hostname;
    assert.match(host, /(^|\.)aqha\.com$/, key);
  }
  const catalog = require("../data/registry-catalog.json");
  const catalogEmails = catalog.filter((doc) => doc.submission && doc.submission.email);
  assert.equal(catalogEmails.length, Object.keys(expectedEmail).length);
  for (const doc of catalogEmails) {
    assert.match(doc.submission.email, /@aqha\.org$/i, doc.key);
    assert.equal(doc.submission.email, expectedEmail[doc.key], doc.key);
    const host = new URL(doc.submission.email_source_url).hostname;
    assert.match(host, /(^|\.)aqha\.com$/, doc.key);
  }
  assert.equal((await call(ben, `/api/my-horses/${id}/registry-documents`)).status, 404);
  assert.equal((await call(null, `/api/my-horses/${id}/registry-documents`)).status, 401);

  const pdf = await call(ann, `/api/my-horses/${id}/registry-documents/aqha_registration_application/prefill`, {
    body: { proposedNames: ["Golden Test", "Second Choice"], choices: { rush: false } },
  });
  assert.equal(pdf.status, 200, pdf.buf.slice(0, 80).toString());
  assert.equal(pdf.buf.subarray(0, 5).toString(), "%PDF-");
  const form = (await PDFDocument.load(pdf.buf)).getForm();
  assert.equal(form.getTextField("A").getText(), "Golden Test");
  assert.equal(form.getTextField("CARD NUMBER").getText() ?? "", "");
  assert.equal(form.getCheckBox("100 RUSH FEE for expedited service").isChecked(), false);

  const jc = await horse(ann, { name: "TB Colt", breed: "Thoroughbred", sex: "colt" });
  const values = await call(ann, `/api/my-horses/${jc}/registry-documents/jc_foal_registration_application/prefill`, { body: {} });
  assert.equal(values.status, 200, JSON.stringify(values.data));
  assert.equal(values.data.mode, "values");
  assert.match(values.data.officialUrl, /^https:\/\//);
  const marked = await call(ann, `/api/my-horses/${jc}/registry-documents/jc_foal_registration_application/status`, {
    body: { status: "submitted", method: "online", submittedOn: "2026-12-12", trackingNumber: "IR-1" },
  });
  assert.equal(marked.status, 200, JSON.stringify(marked.data));
  assert.equal(marked.data.filing.status, "submitted");
  assert.equal(marked.data.filing.trackingNumber, "IR-1");
  const sent = await call(ann, `/api/my-horses/${id}/registry-documents/aqha_registration_application/status`, {
    body: { status: "submitted", method: "email", submittedOn: "2026-12-12" },
  });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  assert.equal(sent.data.filing.method, "email");
  assert.equal(sent.data.filing.submittedOn, "2026-12-12");
  assert.equal(sent.data.filing.trackingNumber, null);
  const refused = await call(ann, `/api/my-horses/${id}/registry-documents/aqha_transfer_report/status`, {
    body: { status: "submitted", method: "email", submittedOn: "2026-12-12" },
  });
  assert.equal(refused.status, 422);
  assert.equal(refused.data.code, "method_not_allowed");

  process.env.FEATURE_REGISTRY_DOCUMENT_CENTER = "off";
  assert.equal((await call(ann, `/api/my-horses/${id}/registry-documents`)).status, 404);
  delete process.env.FEATURE_REGISTRY_DOCUMENT_CENTER;
});

test("a horse document stays private, and a soft delete hides it", async () => {
  const id = await horse(ann, { name: "Papers" });
  const expiresOn = utcDaysFromToday(10);
  const uploaded = await call(ann, `/api/my-horses/${id}/documents?type=coggins&title=Coggins%202026&expiresOn=${expiresOn}`, { raw: JPEG, type: "image/jpeg" });
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.data));
  assert.equal(uploaded.data.document.visibility, "owner");
  assert.equal(uploaded.data.document.expiring, true);
  assert.equal(uploaded.data.document.expired, false);
  assert.equal(uploaded.data.document.file.name.includes("http"), false);
  const file = await call(ann, `/api/my-horses/${id}/documents/${uploaded.data.document.id}/file`);
  assert.equal(file.status, 200);
  assert.equal(file.buf[0], 0xff);
  assert.equal((await call(ben, `/api/my-horses/${id}/documents/${uploaded.data.document.id}/file`)).status, 404);
  const renamed = await call(ann, `/api/my-horses/${id}/documents/${uploaded.data.document.id}`, { method: "PATCH", body: { title: "Coggins copy" } });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.data.document.title, "Coggins copy");
  assert.equal((await call(ann, `/api/my-horses/${id}/documents/${uploaded.data.document.id}`, { method: "DELETE" })).status, 200);
  assert.equal((await call(ann, `/api/my-horses/${id}/documents`)).data.documents.length, 0);
  const bad = await call(ann, `/api/my-horses/${id}/documents?type=coggins&title=Nope`, { raw: Buffer.from("not a photo"), type: "image/jpeg" });
  assert.equal(bad.status, 415);
});
