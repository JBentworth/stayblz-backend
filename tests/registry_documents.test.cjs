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
const pdfParse = require("pdf-parse");
async function pdfText(buf) {
  return (await pdfParse(Buffer.from(buf))).text ?? "";
}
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
  return { status: response.status, data, buf, headers: Object.fromEntries(response.headers.entries()) };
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
  const text = await pdfText(filled);
  assert.match(text, /FAKE HORSE/);
  assert.equal(/4242|4111/.test(text), false);
  assert.equal((await PDFDocument.load(filled)).getForm().getFields().length, 0);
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
  assert.ok(flat.every((doc) => /^https:\/\//.test(doc.officialFormUrl || "")), "every form has an official AQHA form URL");
  const embryo = flat.find((doc) => doc.key === "aqha_embryo_transfer_enrollment");
  const leaseForm = flat.find((doc) => doc.key === "aqha_registration_lease_form");
  assert.equal(embryo.rushAvailable, false);
  assert.equal(embryo.rush, null);
  assert.equal(embryo.mareOnly, true);
  assert.equal(leaseForm.rushAvailable, false);
  assert.equal(leaseForm.rush, null);
  assert.ok(flat.every((doc) => doc.fees.length === 0 ? doc.feeNote === "Check current fee" : doc.fees.every((fee) => fee.sourceUrl && fee.verifiedOn === "2026-12-12")));
  const transfer = flat.find((doc) => doc.key === "aqha_transfer_report");
  assert.equal(transfer.replyToEmail, "ann@example.test");
  assert.ok(transfer.fields.some((field) => /date of sale/i.test(field.label)));
  assert.equal(transfer.signatureSpots.some((spot) => spot.who === "Seller" && spot.owner), true);
  assert.equal(transfer.signatureSpots.some((spot) => spot.who === "Buyer" && !spot.owner), true);
  const internationalForm = flat.find((doc) => doc.key === "aqha_international_registration_application");
  assert.match(internationalForm.officialFormUrl, /^https:\/\/www\.aqha\.com\//);
  assert.equal(internationalForm.pdfUrl, internationalForm.officialFormUrl);
  const registration = flat.find((doc) => doc.key === "aqha_registration_application");
  assert.ok(registration.fields.some((field) => field.label.startsWith("Genetic testing") && field.input === "choice" && field.choices.length));
  assert.ok(registration.fields.some((field) => field.label.startsWith("Membership selection") && field.choices.some((choice) => choice.value === "36-month")));
  assert.equal(registration.signatureSpots.every((spot) => spot.who !== "You"), true);
  assert.equal(transfer.submission.methods.some((method) => method.type === "email"), false);
  assert.ok(transfer.submission.methods.some((method) => method.type === "mail" && /original Certificate/.test(method.notes)));
  assert.match(transfer.submission.steps.join(" "), /Mail to AQHA/);
  const nameChange = flat.find((doc) => doc.key === "aqha_horse_name_change");
  assert.equal(nameChange.submission.mailUsps, "AQHA, P.O. Box 200, Amarillo, TX 79168");
  assert.equal(nameChange.submission.mailOvernight, "American Quarter Horse Association, 1600 Quarter Horse Dr., Amarillo, TX 79104");
  assert.equal(nameChange.submission.maxAttachmentBytes, 10 * 1024 * 1024);
  assert.equal(nameChange.originalCertificateRequired, true);
  assert.match(nameChange.originalCertificateHint, /REG118/);
  assert.equal(transfer.originalCertificateRequired, true);
  const international = flat.find((doc) => doc.key === "aqha_international_registration_application");
  assert.equal(international.submission.email, "internationalreg@aqha.org");
  const expectedEmail = {
    aqha_registration_application: "registration@aqha.org",
    aqha_stallion_breeding_report: "sbr@aqha.org",
    aqha_corrected_certificate: "registration@aqha.org",
    aqha_international_registration_application: "internationalreg@aqha.org",
    aqha_dna_identity_form: "registration@aqha.org",
    aqha_brazilian_foal_registration_permit: "international@aqha.org",
    aqha_horse_name_change: "registration@aqha.org",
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
  assert.equal(pdf.headers["x-stayblz-pdf-final"], "0");
  assert.match(pdf.headers["x-stayblz-official-form-url"] || "", /^https:\/\//);
  assert.equal(pdf.buf.subarray(0, 5).toString(), "%PDF-");
  const filledText = await pdfText(pdf.buf);
  assert.match(filledText, /Golden Test/);
  assert.equal(/4242|4111/.test(filledText), false);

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

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const PDF = Buffer.from("%PDF-1.1\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");

test("owner profile, name-change mapping, wizard answers, coverage, signature, owners, payment, email, and returned papers", async () => {
  await database.db.query(
    "update accounts set phone_e164=$2, city='Amarillo' where id=$1",
    [ann, "+18065550100"],
  );
  await database.db.query(
    `insert into billing_profiles(account_id, name, email, line1, line2, city, region, postal, country)
     values ($1, 'Ann Archer', 'ann@example.test', '1600 Quarter Horse Drive', '', 'Amarillo', 'TX', '79104', 'US')
     on conflict (account_id) do update set line1=excluded.line1, city=excluded.city, region=excluded.region, postal=excluded.postal`,
    [ann],
  );
  await database.db.query(
    `insert into registry_memberships(account_id, registry, member_id, expires_on, term)
     values ($1, 'AQHA', '1234567', '2027-12-31', '12-month')
     on conflict (account_id, registry) do update set member_id=excluded.member_id`,
    [ann],
  );

  const { prefillCoverage, catalogDocument } = require("../dist/lib/registryCatalog");
  const coverage = prefillCoverage(catalogDocument("aqha_horse_name_change"), {
    "horse.name": "Bugs Money June",
    "horse.registration_number": "555",
    proposed_names: "New Name",
    "owner.full_name": "Ann Archer",
    "owner.address": "1600 Quarter Horse Drive",
    "owner.city_state": "Amarillo, TX",
    "owner.zip": "79104",
    "owner.phone": "+18065550100",
    "owner.email": "ann@example.test",
    "owner.member_id": "1234567",
  });
  assert.equal(coverage.missing.includes("Signature of owner / authorized agent"), false);
  assert.equal(coverage.missing.includes("Date"), false);
  assert.equal(coverage.missing.some((label) => /signature|^date$/i.test(label)), false);

  const map = pdfMap("aqha_horse_name_change");
  const byField = Object.fromEntries(map.text.map((row) => [row.acroform, row.source]));
  assert.equal(byField.ADDRESS, "owner.address");
  assert.equal(byField.DATE, "form.date");
  assert.equal(byField["CITY STATE"], "owner.city_state");
  assert.equal(byField["EMAIL ADDRESS"], "owner.email");
  assert.equal(byField["ZIP CODE"], "owner.zip");
  assert.equal(byField["DAYTIME TELEPHONE NUMBER"], "owner.phone");
  assert.equal(byField["1"], "proposed_names.0");
  assert.equal(byField["2"], "proposed_names.1");
  assert.equal(byField["3"], "proposed_names.2");

  const id = await horse(ann, { name: "Bugs Money June", registrationNumber: "5656565" });
  await database.db.query("update owner_horses set registration_number='5656565' where id=$1", [id]);

  const filled = await call(ann, `/api/my-horses/${id}/registry-documents/aqha_horse_name_change/prefill`, {
    body: {
      proposedNames: "Choice One\nChoice Two\nChoice Three",
      answers: { "horse.name": "Bugs Money June" },
      speed: "rush",
      confirmDate: true,
      owners: [{ name: "Ann Archer" }, { name: "Ben Bishop", memberId: "7654321" }],
      paymentMethod: "general_account",
    },
  });
  assert.equal(filled.status, 200, filled.buf.slice(0, 80).toString());
  const filledText = await pdfText(filled.buf);
  assert.match(filledText, /1600 Quarter Horse Drive/);
  assert.match(filledText, /Amarillo, TX/);
  assert.match(filledText, /ann@example\.test/);
  assert.match(filledText, /79104/);
  assert.match(filledText, /\+18065550100/);
  assert.match(filledText, /1234567/);
  assert.match(filledText, /Choice One/);
  assert.match(filledText, /Choice Two/);
  assert.match(filledText, /Choice Three/);
  assert.match(filledText, /Ann Archer/);
  assert.match(filledText, /Ben Bishop/);
  assert.match(filledText, /\d{2}\/\d{2}\/\d{4}/);
  assert.equal(/4242|4111/.test(filledText), false);

  const wizard = await call(ann, `/api/my-horses/${id}/registry-documents/aqha_horse_name_change/prefill`, {
    body: { proposedNames: ["Wizard Name"], answers: { "owner.phone": "806-555-0199" }, choices: { rush: false } },
  });
  assert.equal(wizard.status, 200);
  const wizardText = await pdfText(wizard.buf);
  assert.match(wizardText, /Wizard Name/);
  assert.match(wizardText, /806-555-0199/);

  const card = await call(ann, `/api/my-horses/${id}/registry-documents/aqha_horse_name_change/prefill`, {
    body: {
      paymentMethod: "card",
      card: { number: "4111111111111111", exp: "1228", name: "Ann Archer", zip: "79104", phone: "8065550100", brand: "visa" },
    },
  });
  assert.equal(card.status, 200);
  const cardText = await pdfText(card.buf);
  assert.match(cardText.replace(/\s+/g, ""), /4111111111111111/);
  assert.match(cardText, /Ann Archer/);
  const stored = await database.db.query("select emailed_to from registry_document_filings where horse_id=$1", [id]);
  assert.equal(JSON.stringify(stored.rows).includes("4111111111111111"), false);

  const missingSig = await call(ann, "/api/registry-documents/signature");
  assert.equal(missingSig.status, 200, JSON.stringify(missingSig.data));
  assert.equal(missingSig.data.signature, null);
  const typed = await call(ann, "/api/registry-documents/signature", { method: "PUT", body: { method: "typed", typedName: "Ann Archer" } });
  assert.equal(typed.status, 200, JSON.stringify(typed.data));
  assert.equal(typed.data.signature.method, "typed");
  const drawn = await call(ann, "/api/registry-documents/signature", {
    method: "PUT",
    body: { method: "drawn", pngBase64: PNG.toString("base64") },
  });
  assert.equal(drawn.status, 200, JSON.stringify(drawn.data));
  assert.equal(drawn.data.signature.method, "drawn");
  const loaded = await call(ann, "/api/registry-documents/signature");
  assert.equal(loaded.data.signature.method, "drawn");
  const huge = await call(ann, "/api/registry-documents/signature", {
    method: "PUT",
    body: { method: "drawn", pngBase64: "A".repeat(100) },
  });
  assert.equal(huge.status, 400);

  const signed = await call(ann, `/api/my-horses/${id}/registry-documents/aqha_horse_name_change/prefill`, {
    body: { applySignature: true, signedRoles: ["Owner"], confirmDate: true, owners: [{ name: "Ann Archer" }, { name: "Ben Bishop" }] },
  });
  assert.equal(signed.status, 200);
  assert.equal(signed.headers["x-stayblz-pdf-final"], "1");
  const signedPdf = await PDFDocument.load(signed.buf);
  assert.ok(signedPdf.getPageCount() >= 1);

  const noEmail = await call(ann, `/api/my-horses/${id}/registry-documents/aqha_transfer_report/email-aqha`, { body: { applySignature: true } });
  assert.equal(noEmail.status, 422);
  assert.equal(noEmail.data.code, "method_not_allowed");
  const unsignedHorse = await horse(ben, { name: "Unsigned Horse" });
  const unsigned = await call(ben, `/api/my-horses/${unsignedHorse}/registry-documents/aqha_horse_name_change/email-aqha`, { body: {} });
  assert.equal(unsigned.status, 422);
  assert.equal(unsigned.data.code, "signature_required");
  const emailed = await call(ann, `/api/my-horses/${id}/registry-documents/aqha_horse_name_change/email-aqha`, {
    body: { applySignature: true, confirmDate: true, paymentMethod: "aqha_account" },
  });
  assert.equal(emailed.status, 200, JSON.stringify(emailed.data));
  assert.equal(emailed.data.emailedTo, "registration@aqha.org");
  assert.equal(emailed.data.cc, "ann@example.test");
  assert.equal(emailed.data.replyTo, "ann@example.test");
  assert.match(emailed.data.filename, /aqha_horse_name_change/);
  assert.match(emailed.data.sentAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(emailed.data.savedToHorse, true);
  assert.ok(emailed.data.savedCopy.id);
  assert.equal(emailed.data.filing.status, "submitted");
  assert.equal(emailed.data.filing.method, "email");
  assert.equal(emailed.data.originalCertificateRequired, true);

  const papers = await call(ann, `/api/my-horses/${id}/registry-documents/aqha_horse_name_change/papers?name=returned.pdf`, {
    raw: PDF,
    type: "application/pdf",
  });
  assert.equal(papers.status, 201, JSON.stringify(papers.data));
  assert.equal(papers.data.paper.kind, "registration");
  assert.equal(papers.data.filing.status, "accepted");
  assert.ok(papers.data.filing.paperId);
  const listed = await call(ann, `/api/horse-papers/${id}`);
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.equal(listed.data.papers.some((paper) => paper.id === papers.data.paper.id && paper.kind === "registration"), true);

  const markHorse = await horse(ann, { name: "Mark Horse" });
  await database.db.query(
    "insert into registry_filings (owner_horse_id, created_by, registry, document_type, status, markings, markings_status) values ($1, $2, 'AQHA', 'aqha-registration-application', 'draft', $3, 'needs_owner_confirmation')",
    [markHorse, ann, { description: "QA Test star" }],
  );
  const confirmed = await call(ann, `/api/my-horses/${markHorse}/markings/confirm`, { method: "PUT", body: { description: "QA Test star" } });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));
  assert.equal(confirmed.data.status, "confirmed");
  assert.equal(confirmed.data.markings.description, "QA Test star");
  const emptyHorse = await horse(ann, { name: "No Markings Horse" });
  const noop = await call(ann, `/api/my-horses/${emptyHorse}/markings/confirm`, { method: "PUT", body: { description: "QA Test star" } });
  assert.equal(noop.status, 200, JSON.stringify(noop.data));
  assert.equal(noop.data.noop, true);
  assert.equal(noop.data.markings.description, "QA Test star");
  const internationalHorse = await horse(ann, { name: "International Markings" });
  await call(ann, `/api/my-horses/${internationalHorse}/registry-documents/aqha_international_registration_application/prefill`, { body: {} });
  const internationalConfirm = await call(ann, `/api/my-horses/${internationalHorse}/markings/confirm`, { method: "PUT", body: { description: "QA Test star" } });
  assert.equal(internationalConfirm.status, 200, JSON.stringify(internationalConfirm.data));
  assert.equal(internationalConfirm.data.noop, true);
  assert.equal(internationalConfirm.data.markings.description, "QA Test star");

  const gelding = await horse(ann, { name: "Not A Mare", sex: "gelding" });
  const mareOnly = await call(ann, `/api/my-horses/${gelding}/registry-documents/aqha_embryo_transfer_enrollment/prefill`, { body: {} });
  assert.equal(mareOnly.status, 422, JSON.stringify(mareOnly.data));
  assert.equal(mareOnly.data.code, "mare_required");

  const leaseHorse = await horse(ann, { name: "Lease Horse", sex: "mare" });
  await database.db.query(
    `insert into registry_memberships(account_id, registry, member_id, expires_on, term)
     values ($1, 'AQHA', '7000001', '2028-01-01', '12-month')
     on conflict (account_id, registry) do update set member_id=excluded.member_id`,
    [ann],
  );
  const leasePdf = await call(ann, `/api/my-horses/${leaseHorse}/registry-documents/aqha_registration_lease_form/prefill`, {
    body: {
      answers: { "Name of lessee": "QA Lessee", "Lessee AQHA Member ID": "7000002", "AQHA Member ID": "7000002" },
      confirmDate: true,
      applySignature: true,
      signedRoles: ["Owner"],
      paymentMethod: "hand",
      signature: { method: "typed", typedName: "Ann Archer" },
    },
  });
  assert.equal(leasePdf.status, 200, leasePdf.buf.slice(0, 80).toString());
  assert.equal(leasePdf.headers["x-stayblz-pdf-final"], "1");
  assert.equal(leasePdf.headers["x-stayblz-signer-name"], "Ann Archer");
  const leaseText = await pdfText(leasePdf.buf);
  assert.equal((leaseText.match(/7000001/g) ?? []).length, 2);
  assert.equal((leaseText.match(/7000002/g) ?? []).length, 2);
  const bothSigned = await call(ann, `/api/my-horses/${leaseHorse}/registry-documents/aqha_registration_lease_form/prefill`, {
    body: {
      answers: { "Name of lessee": "QA Lessee", "Lessee AQHA Member ID": "7000002" },
      confirmDate: true,
      applySignature: true,
      paymentMethod: "hand",
      signatures: [
        { who: "Owner", method: "typed", typedName: "Ann Archer" },
        { who: "Lessee", method: "typed", typedName: "QA Lessee" },
      ],
    },
  });
  assert.equal(bothSigned.status, 200, bothSigned.buf.slice(0, 80).toString());
  assert.equal(bothSigned.headers["x-stayblz-signer-name"], "Ann Archer");
  const bothText = await pdfText(bothSigned.buf);
  assert.match(bothText, /Ann Archer/);
  assert.match(bothText, /QA Lessee/);

  const removed = await call(ann, "/api/registry-documents/signature", { method: "DELETE" });
  assert.equal(removed.status, 200);
  assert.equal((await call(ann, "/api/registry-documents/signature")).data.signature, null);
});
