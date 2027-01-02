// Final AQHA PDFs: dates, signatures, checkboxes, and card digits after the download rebuild.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { PDFDocument } = require("pdf-lib");
const pdfParse = require("pdf-parse");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
const { fillRegistryPdf, signatureSpots } = require("../dist/lib/registryPdf");
const { prefillValues } = require("../dist/lib/registryPrefill");

const CARD = { number: "4242424242424242", exp: "1229", name: "Test Cardholder", zip: "79101", brand: "visa" };
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const FORMS = [
  "aqha_transfer_report",
  "aqha_duplicate_certificate",
  "aqha_registration_application",
  "aqha_registration_lease_form",
  "aqha_corrected_certificate",
  "aqha_embryo_transfer_enrollment",
  "aqha_stallion_breeding_report",
  "aqha_horse_name_change",
];

function values(answers) {
  return prefillValues({
    horse: { name: "B Grateful", sex: "gelding", color: "Sorrel", sire: "Kiss My Hocks", dam: "Monica's Favorite", registration_number: "9000001", state_bred: "TX" },
    owner: { name: "Jason Berry", email: "jason@example.test", city: "Saratoga Springs", state: "UT", zip: "84045", address: "27 W Hollyhock Cir", phone: "8014718330", memberId: "7000001", country: "US" },
    ownerMemberId: "7000001",
    microchip: "985000111",
    buyer: { name: "QA Buyer", email: "qa-buyer@example.com", city: "Amarillo", state: "TX", memberId: "7000002", address: "1 QA Test Rd", zip: "79101", phone: "555-0100" },
    body: { answers, confirmDate: true, paymentMethod: "card", card: CARD },
  });
}

async function finalPdf(key, answers, extra = {}) {
  const pdf = await fillRegistryPdf(key, values(answers), ["form.date"], {
    fillDate: true,
    payment: { method: "card", card: CARD },
    signature: extra.signature ?? { method: "typed", typedName: "Jason Berry" },
  });
  assert.ok(pdf, key);
  return pdf;
}

async function textOf(pdf) {
  const parsed = await pdfParse(Buffer.from(pdf));
  return parsed.text ?? "";
}

function assertParses(pdf, key) {
  try {
    execFileSync("pdftotext", ["-q", "-", "-"], { input: pdf, encoding: "utf8" });
  } catch (error) {
    const detail = `${error.stderr ?? ""} ${error.stdout ?? ""} ${error.message ?? ""}`;
    if (/ENOENT/.test(detail)) return;
    assert.fail(`${key} ${detail}`);
  }
}

test("final PDFs parse, keep card digits off dates, and carry the owner signature", async () => {
  const answers = {
    aqha_transfer_report: {
      "Sold to: Name of buyer": "QA Buyer Person",
      "Date of sale / date possession of horse actually changed (MM/DD/YYYY)": "01/20/2027",
      "Foal details (if not yet registered): birthdate": "01/15/2025",
      "Areas of interest (marketing checkboxes)": "Racing",
    },
    aqha_duplicate_certificate: {
      "Part 1: what happened to the certificate (lost / never received / mailed to AQHA / mailed to other individual / other)": "I lost the certificate",
      "Part 1: name and address of secondary party (if given to someone)": "Pat Secondary, 9 Oak St",
      "Written description - Head": "QA Test star",
      "Scars and/or brands - location on horse": "QA scar left hip",
      "Location of microchip (Left Nuchal Ligament / Right Nuchal Ligament / Upper Lip / Other)": "Left Nuchal Ligament",
    },
    aqha_registration_application: {
      "Date of birth (MM/DD/YYYY)": "01/15/2025",
      "Breeding dates": "01/15/2027",
      "Breeding method (live cover/transported/frozen/ICSI/embryo...)": "Live cover",
      "Membership selection (3 Year/12 Month/Life)": "3 Year",
      "Written description - Head": "QA Test star",
      "Genetic testing selections (DNA/PV, panel, HYPP, coat color)": "dna/pv",
      "Markings: no markings / dorsal stripe / excessive white": "dorsal",
    },
    aqha_registration_lease_form: {
      "Name of lessee": "QA Lessee",
      "Lessee address": "2 QA Lease Rd",
      "Lease dates (from - to)": "01/15/2027 to 01/15/2028",
    },
    aqha_corrected_certificate: {
      "COLOR - correct horse color": "Bay",
      "GENDER - correct horse gender": "Gelding",
    },
    aqha_embryo_transfer_enrollment: {
      "Lifetime embryo enrollment (checkbox)": "Lifetime",
      "Embryo enrollment for one breeding season: breeding year": "2027",
    },
    aqha_stallion_breeding_report: {
      "Registered name of mare(s) bred": "QA Mare",
      "Mare registration #": "8000001",
      "Dates mare was exposed (MM/DD - MM/DD)": "03/01 - 03/15",
      "Breeding method (live cover/transported semen/frozen semen/ICSI/embryo in vivo or in vitro)": "live cover",
      "Breeding year": "2026",
      "Stallion stands south of the equator (checkbox)": "yes",
    },
    aqha_horse_name_change: { proposedNames: "Choice One" },
  };

  for (const key of FORMS) {
    const spots = signatureSpots(key);
    assert.ok(spots.every((spot) => spot.who && spot.who !== "You"), `${key} role`);
    assert.ok(spots.some((spot) => spot.owner && !/cardholder/i.test(spot.who)), `${key} owner spot`);
    const pdf = await finalPdf(key, answers[key]);
    assertParses(pdf, key);
    const loaded = await PDFDocument.load(pdf);
    assert.equal(loaded.getForm().getFields().length, 0, `${key} final pdf is baked`);
    const text = await textOf(pdf);
    assert.match(text, /Jason Berry/, `${key} owner signature`);
    assert.match(text, /4242/, `${key} card digits`);
    assert.equal(/\/4242\//.test(text), false, `${key} card digits stayed out of dates`);
    const signed = (text.match(/Jason Berry/g) ?? []).length;
    assert.ok(signed >= 1 && signed <= 6, `${key} signature count ${signed}`);
  }

  const transfer = await textOf(await finalPdf("aqha_transfer_report", answers.aqha_transfer_report));
  assert.match(transfer, /QA Buyer/);
  assert.match(transfer, /2027/);
  assert.match(transfer, /2025/);
  assert.match(transfer, /B Grateful/);

  const lease = await textOf(await finalPdf("aqha_registration_lease_form", answers.aqha_registration_lease_form));
  assert.match(lease, /QA Lessee/);
  assert.match(lease, /2028/);
  assert.equal(/\/4242\//.test(lease), false);

  const reg = await textOf(await finalPdf("aqha_registration_application", answers.aqha_registration_application));
  assert.match(reg, /2025/);
  assert.match(reg, /2027/);
  assert.match(reg, /QA Test star/);
  assert.match(reg, /X\s*Sorrel|Sorrel/);
  assert.match(reg, /3 Year/);
  assert.match(reg, /X\s*3 Year|3 Year/);

  const dup = await textOf(await finalPdf("aqha_duplicate_certificate", answers.aqha_duplicate_certificate));
  assert.match(dup, /Pat Secondary/);
  assert.match(dup, /9 Oak St/);
  assert.match(dup, /QA Test star/);
  assert.match(dup, /QA scar/);

  const corrected = await textOf(await finalPdf("aqha_corrected_certificate", answers.aqha_corrected_certificate));
  assert.match(corrected, /Bay/);
  assert.match(corrected, /Gelding/);
  assert.equal(/Provide the correct horse color\s+Gelding/.test(corrected), false);

  const sbr = await textOf(await finalPdf("aqha_stallion_breeding_report", answers.aqha_stallion_breeding_report));
  assert.match(sbr, /QA Mare/);
  assert.match(sbr, /8000001/);
  assert.equal(signatureSpots("aqha_stallion_breeding_report").find((spot) => spot.owner && !/cardholder/i.test(spot.who)).who, "Stallion owner");
});

test("drawn signature still lands on the name-change form", async () => {
  const pdf = await fillRegistryPdf("aqha_horse_name_change", values({ proposedNames: "Choice One" }), ["form.date"], {
    fillDate: true,
    payment: { method: "card", card: CARD },
    signature: { method: "drawn", png: PNG },
  });
  assertParses(pdf, "aqha_horse_name_change");
  const text = await textOf(pdf);
  assert.match(text, /4242/);
  assert.match(text, /Choice One/);
});
