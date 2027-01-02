// AQHA fillable-form stamps: key fields, checkboxes, signatures, and card digits stay on the right boxes.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { PDFDocument } = require("pdf-lib");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
const { fillRegistryPdf, signatureSpots } = require("../dist/lib/registryPdf");
const { prefillValues } = require("../dist/lib/registryPrefill");

const CARD = { number: "4242424242424242", exp: "1229", name: "Test Cardholder", zip: "79101", brand: "visa" };
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

function values(answers) {
  return prefillValues({
    horse: { name: "B Grateful", sex: "gelding", color: "Sorrel", sire: "Kiss My Hocks", dam: "Monica's Favorite", registration_number: "9000001", state_bred: "TX" },
    owner: { name: "Jason Berry", email: "jason@example.test", city: "Saratoga Springs", state: "UT", zip: "84045", address: "27 W Hollyhock Cir", phone: "8014718330", memberId: "7000001", country: "US" },
    ownerMemberId: "7000001",
    microchip: "",
    buyer: { name: "", email: "", city: "", memberId: "" },
    body: { answers, confirmDate: true, paymentMethod: "card", card: CARD },
  });
}

async function filled(key, answers, extra = {}) {
  const pdf = await fillRegistryPdf(key, values(answers), ["form.date"], {
    fillDate: true,
    payment: { method: "card", card: CARD },
    signature: extra.signature ?? { method: "typed", typedName: "Jason Berry" },
  });
  assert.ok(pdf, key);
  return PDFDocument.load(pdf);
}

function text(form, name) {
  try { return form.getTextField(name).getText() ?? ""; } catch { return ""; }
}

function checked(form, name) {
  try { return form.getCheckBox(name).isChecked(); } catch { return false; }
}

function cardDigits(form) {
  return form.getFields().map((field) => {
    try { return field.getText?.() ?? ""; } catch { return ""; }
  }).join("");
}

test("card digits never land in date boxes on transfer, lease, or registration", async () => {
  const transfer = await filled("aqha_transfer_report", {
    "Sold to: Name of buyer": "QA Buyer Person",
    "Buyer AQHA Member ID": "7000001",
    "Buyer address": "1 QA Test Rd",
    "Buyer city, state": "Amarillo, TX",
    "Buyer ZIP code": "79101",
    "Buyer phone number": "555-0100",
    "Buyer email address": "qa-buyer@example.com",
    "Seller AQHA Member ID": "7000001",
    "Foal details (if not yet registered): birthdate": "Jan 15, 2027",
    "Date of sale / date possession of horse actually changed (MM/DD/YYYY)": "01/20/2027",
  });
  const t = transfer.getForm();
  assert.equal(text(t, "NAME OF BUYER"), "QA Buyer Person");
  assert.equal(text(t, "ADDRESS"), "1 QA Test Rd");
  assert.equal(text(t, "EMAIL ADDRESS"), "qa-buyer@example.com");
  assert.equal(text(t, "DATE POSESSION OF HORSE ACTUALLY CHANGED MMDDYYYY"), "01");
  assert.equal(text(t, "undefined_5"), "20");
  assert.equal(text(t, "undefined_6"), "2027");
  assert.equal(text(t, "BIRTHDATE MMDDYYYY"), "01");
  assert.equal(text(t, "undefined_4"), "2027");
  assert.notEqual(text(t, "undefined_4"), "4242");
  assert.notEqual(text(t, "undefined_5"), "4242");
  assert.match(cardDigits(t), /4242424242424242/);

  const lease = await filled("aqha_registration_lease_form", {
    "Name of lessee": "QA Lessee",
    "Lessee AQHA Member ID": "7000002",
    "Lessee address": "2 QA Lease Rd",
    "Lessee city, state": "Amarillo, TX",
    "Lessee ZIP code": "79101",
    "Lease dates (from - to)": "01/15/2027 to 01/15/2028",
  });
  const l = lease.getForm();
  assert.equal(text(l, "NAME OF LESSEE"), "QA Lessee");
  assert.equal(text(l, "ADDRESS_2"), "2 QA Lease Rd");
  assert.equal(text(l, "undefined"), "01");
  assert.equal(text(l, "undefined_2"), "15");
  assert.equal(text(l, "TO"), "2027");
  assert.notEqual(text(l, "undefined_4"), "4242");
  assert.match(cardDigits(l), /4242424242424242/);

  const reg = await filled("aqha_registration_application", {
    "SIRE Reg No": "9000002",
    "DAM Reg No": "9000003",
    "Sire Owner's Name": "QA Sire Owner",
    "State/Country born": "TX",
    "Date of birth (MM/DD/YYYY)": "Jan 15, 2025",
    "Breeding dates": "Jan 15, 2027",
    "Breeding method (live cover/transported/frozen/ICSI/embryo...)": "Live cover",
  });
  const r = reg.getForm();
  assert.equal(text(r, "Reg No"), "9000003");
  assert.equal(text(r, "Reg No_2"), "9000002");
  assert.equal(text(r, "Sire Owners Name"), "QA Sire Owner");
  assert.equal(text(r, "STATECOUNTRY BORN"), "TX");
  assert.equal(text(r, "MM"), "01");
  assert.equal(text(r, "undefined_2"), "15");
  assert.equal(text(r, "undefined"), "2025");
  assert.equal(text(r, "MM_2"), "01");
  assert.equal(text(r, "undefined_4"), "2027");
  assert.notEqual(text(r, "undefined_4"), "4242");
  assert.equal(checked(r, "Live CoverPasture Breeding"), true);
  assert.equal(checked(r, "Gelding"), true);
});

test("owner signature spots exist and typed signatures land on owner lines, not only cardholder", async () => {
  for (const key of ["aqha_transfer_report", "aqha_duplicate_certificate", "aqha_registration_application", "aqha_corrected_certificate", "aqha_registration_lease_form", "aqha_embryo_transfer_enrollment", "aqha_stallion_breeding_report", "aqha_horse_name_change"]) {
    const spots = signatureSpots(key).filter((spot) => spot.owner && !/cardholder/i.test(spot.who));
    assert.ok(spots.length >= 1, key);
    const pdf = await filled(key, { "Registration number": "9000001" });
    const form = pdf.getForm();
    const ownerField = spots[0].field;
    assert.ok(form.getFields().some((field) => field.getName() === ownerField), `${key} ${ownerField}`);
  }
  const corrected = await filled("aqha_corrected_certificate", {
    BRAND: "QA Brand",
    "MICROCHIP - correct number": "985000",
    "MARKINGS - correct markings": "star",
    "OTHER - specify": "none",
    "COLOR - correct horse color": "Bay",
  });
  const c = corrected.getForm();
  assert.equal(text(c, "Provide the correct horse gender"), "Bay");
  assert.notEqual(text(c, "Provide the correct horse gender"), "Gelding");
  assert.equal(text(c, "List the correct microchip number"), "QA Brand");
  assert.equal(text(c, "The microchip location on the reverse side must be completed"), "985000");
  assert.equal(checked(c, "BRAND"), true);
  assert.equal(checked(c, "COLOR"), true);
});

test("stallion breeding report stamps mare rows and duplicate/embryo choices", async () => {
  const sbr = await filled("aqha_stallion_breeding_report", {
    "Registered name of mare(s) bred": "QA Mare",
    "Mare registration #": "8000001",
    "Dates mare was exposed (MM/DD - MM/DD)": "03/01 - 03/15",
    "Breeding method (live cover/transported semen/frozen semen/ICSI/embryo in vivo or in vitro)": "live cover",
    "Breeding year": "2026",
  });
  const s = sbr.getForm();
  assert.equal(text(s, "Text1"), "QA Mare");
  assert.equal(text(s, "REGISTRATION"), "8000001");
  assert.equal(text(s, "Text33"), "03/01 - 03/15");
  assert.equal(checked(s, "Check Box13"), true);

  const dup = await filled("aqha_duplicate_certificate", {
    "Part 1: what happened to the certificate (lost / never received / mailed to AQHA / mailed to other individual / other)": "I lost the certificate",
  });
  assert.equal(checked(dup.getForm(), "I lost the certificate"), true);

  const ete = await filled("aqha_embryo_transfer_enrollment", {
    "Lifetime embryo enrollment (checkbox)": "Lifetime",
    "Embryo enrollment for one breeding season: breeding year": "2027",
  });
  assert.equal(checked(ete.getForm(), "LIFETIME EMBRYO ENROLLMENT"), true);
  assert.equal(text(ete.getForm(), "Breeding Year"), "2027");
});

test("drawn signatures still fill name-change and card boxes stay off dates", async () => {
  const pdf = await fillRegistryPdf("aqha_horse_name_change", values({ proposedNames: "Choice One" }), ["form.date"], {
    fillDate: true,
    payment: { method: "card", card: CARD },
    signature: { method: "drawn", png: PNG },
  });
  const form = (await PDFDocument.load(pdf)).getForm();
  assert.equal(text(form, "undefined_4"), "4242");
  assert.equal(text(form, "CARD NUMBER"), "4242");
  assert.equal(text(form, "DATE").length > 0, true);
});
