import { readFileSync } from "node:fs";
import path from "node:path";
import { breedCode, type RegistryCode } from "./careNetwork";

export type CatalogFee = {
  label: string;
  amount_usd: number | null;
  member_or_not?: string;
  source_url?: string;
  note?: string;
};

export type CatalogField = { label: string; stayblz_source: string | null; required?: boolean | null; note?: string | null };

export type WizardField = {
  label: string;
  source: string | null;
  required: boolean;
  input: "text" | "date" | "choice" | "checkbox" | "signature" | "photo";
  choices?: { value: string; label: string }[];
};

export type CatalogDocument = {
  key: string;
  registry: string;
  breed: string;
  title: string;
  category: string;
  purpose: string;
  official_page_url: string | null;
  online_option_url: string | null;
  pdf_url: string | null;
  who_signs: string;
  notarization_required: boolean;
  fees: CatalogFee[];
  fee_note: string | null;
  rush_option: { amount_usd?: number; label?: string; source_url?: string } | null;
  verified_on: string;
  fields: CatalogField[];
  submission: { methods?: string[]; mail_address?: string | null; fax?: string | null; email?: string | null; notes?: string };
  caveats: string[];
  source_urls: string[];
  form_number_version?: string | null;
};

const catalog = JSON.parse(readFileSync(path.resolve(__dirname, "../../data/registry-catalog.json"), "utf8")) as CatalogDocument[];

/** Old filing ids stay usable on the document-center routes. */
const LEGACY: Record<string, string> = {
  "aqha-registration-application": "aqha_registration_application",
  "aqha-transfer-report": "aqha_transfer_report",
  "aqha-stallion-breeding-report": "aqha_stallion_breeding_report",
  "aqha-registration-lease": "aqha_registration_lease_form",
  "aqha-embryo-enrollment": "aqha_embryo_transfer_enrollment",
  "jc-foal-registration": "jc_foal_registration_application",
  "jc-transfer-of-ownership": "jc_transfer_of_ownership",
  "jc-live-foal-report": "jc_live_foal_no_foal_report",
  "jc-report-of-mares-bred": "jc_report_of_mares_bred",
};

const TB_BLOCK = /embryo|frozen semen|artificial insemination/i;

export function officialFormUrl(doc: CatalogDocument) {
  return doc.pdf_url || doc.official_page_url || doc.online_option_url || doc.source_urls[0] || null;
}

export function catalogDocument(key: string) {
  const id = LEGACY[key] ?? key;
  return catalog.find((doc) => doc.key === id);
}

export function documentsForHorseBreed(breedText: string) {
  const code = breedCode(breedText);
  if (!code) return [];
  const want = code === "quarter_horse" ? "Quarter Horse" : "Thoroughbred";
  return catalog.filter((doc) => {
    if (doc.breed !== want) return false;
    if (code === "thoroughbred" && TB_BLOCK.test(`${doc.key} ${doc.title} ${doc.category} ${doc.purpose}`)) return false;
    return true;
  });
}

export function registryOf(breedText: string): RegistryCode | null {
  const code = breedCode(breedText);
  if (!code) return null;
  return code === "quarter_horse" ? "AQHA" : "JC";
}

const CARD_NOTE = /3\s*%/;

export function cardSurcharge(doc: CatalogDocument) {
  const line = doc.caveats.find((note) => CARD_NOTE.test(note));
  return line ?? null;
}

const VERIFIED_ON = "2026-12-12";

/** Email filing addresses read from aqha.com or an AQHA form this session. Anything else stays mail or online. */
const EMAIL_FILING: Record<string, { to: string; notes: string; sourceUrl: string }> = {
  aqha_registration_application: {
    to: "registration@aqha.org",
    notes: "AQHA lists a scanned registration application emailed here as the second way to file, after online registration. Photo attachments to this address must total 10 MB or smaller.",
    sourceUrl: "https://www.aqha.com/-/how-to-register-your-aqha-foal",
  },
  aqha_stallion_breeding_report: {
    to: "sbr@aqha.org",
    notes: "If you cannot file online, AQHA says a written stallion breeding report can be emailed here.",
    sourceUrl: "https://www.aqha.com/-/how-to-file-a-stallion-breeding-report-online",
  },
  aqha_corrected_certificate: {
    to: "registration@aqha.org",
    notes: "Emailing the correction holds the date AQHA received it. The original certificate still has to be mailed. Photos may be mailed or emailed.",
    sourceUrl: "https://www.aqha.com/-/free-corrections",
  },
  aqha_international_registration_application: {
    to: "internationalreg@aqha.org",
    notes: "The form says completed forms and questions can be sent here. AQHA processes an international application that comes from the approved affiliate that issued the certificate.",
    sourceUrl: "https://newprod.aqha.com/documents/82601/5438048/International%20Registration%20Application.pdf/a45fdc37-ddad-c6ba-d13f-64d030b64976",
  },
  aqha_dna_identity_form: {
    to: "registration@aqha.org",
    notes: "The form says to send the completed form to AQHA, P.O. Box 200, Amarillo, TX 79168, or to this address.",
    sourceUrl: "https://newprod.aqha.com/documents/82601/5438048/DNA%20Identity%20Form.pdf/beb95a18-d1a7-7cef-5f42-03efc38d7988",
  },
  aqha_horse_name_change: {
    to: "registration@aqha.org",
    notes: "The Horse Name Change form lists mail and fax. AQHA's registration desk at this address is the same inbox already named for registration filings. The original Certificate of Registration still has to be mailed.",
    sourceUrl: "https://www.aqha.com/-/free-corrections",
  },
  aqha_brazilian_foal_registration_permit: {
    to: "international@aqha.org",
    notes: "AQHA says the current stallion owner emails the signed permit here. AQHA then sends it to ABQM.",
    sourceUrl: "https://www.aqha.com/brazilian-foal-authorization",
  },
};

export const AQHA_MAIL_USPS = "AQHA, P.O. Box 200, Amarillo, TX 79168";
export const AQHA_MAIL_OVERNIGHT = "American Quarter Horse Association, 1600 Quarter Horse Dr., Amarillo, TX 79104";
export const AQHA_REGISTRATION_EMAIL = "registration@aqha.org";
export const AQHA_INTERNATIONAL_EMAIL = "internationalreg@aqha.org";
export const AQHA_EMAIL_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;

export type SubmissionMethod = {
  type: "online" | "mail" | "email";
  to: string | null;
  address: string | null;
  notes: string;
  sourceUrl: string;
  verifiedOn: string;
  steps: string[];
  mailto?: string;
  maxAttachmentBytes?: number;
};

export function originalCertificateHint(doc: CatalogDocument, foaledYear: number | null) {
  const needsOriginal = doc.key === "aqha_horse_name_change" || doc.key === "aqha_transfer_report";
  const pre2027 = foaledYear == null || foaledYear < 2027;
  if (!needsOriginal || !pre2027) {
    return { originalCertificateRequired: false, foaledYear, rule: null as string | null, hint: null as string | null };
  }
  return {
    originalCertificateRequired: true,
    foaledYear,
    rule: "REG118",
    hint: "AQHA Rule REG118: for a horse foaled before 2027, send the original Certificate of Registration with this form.",
  };
}

function mailto(to: string, horseName: string, title: string) {
  const subject = [horseName, title].filter(Boolean).join(" — ").slice(0, 140);
  return `mailto:${to}?subject=${encodeURIComponent(subject)}`;
}

const listed = (doc: CatalogDocument) => new Set(doc.submission.methods ?? []);

/** One entry per way AQHA or the Jockey Club actually publishes. Email is included only when an official page names the address. */
export function submissionMethods(doc: CatalogDocument, horseName = ""): SubmissionMethod[] {
  const out: SubmissionMethod[] = [];
  const page = doc.official_page_url || doc.source_urls[0] || "";
  const online = doc.online_option_url || null;
  if (online && listed(doc).has("online")) {
    out.push({
      type: "online",
      to: null,
      address: null,
      notes: "",
      sourceUrl: online,
      verifiedOn: doc.verified_on || VERIFIED_ON,
      steps: [`File online at ${online}`],
    });
  }
  const wantsMail = listed(doc).has("mail") || (listed(doc).size === 0 && !!doc.submission.mail_address);
  if (doc.submission.mail_address && wantsMail) {
    const original = /original certificate/i.test(`${doc.submission.notes ?? ""} ${doc.key}`);
    const notes = doc.key === "aqha_transfer_report" || doc.key === "aqha_corrected_certificate"
      ? "The original Certificate of Registration still has to be mailed with this form."
      : original
        ? "Include the original Certificate of Registration."
        : "";
    const steps = [`Mail to ${doc.submission.mail_address}`];
    if (notes) steps.push(notes);
    out.push({
      type: "mail",
      to: null,
      address: doc.submission.mail_address,
      notes,
      sourceUrl: doc.key === "aqha_transfer_report" ? "https://www.aqha.com/-/aqha-transfer-faqs" : page,
      verifiedOn: VERIFIED_ON,
      steps,
    });
  }
  const email = EMAIL_FILING[doc.key];
  if (email) {
    const link = mailto(email.to, horseName, doc.title);
    out.push({
      type: "email",
      to: email.to,
      address: null,
      notes: email.notes,
      sourceUrl: email.sourceUrl,
      verifiedOn: VERIFIED_ON,
      steps: [`Email a scan of the signed form to ${email.to}`, email.notes],
      mailto: link,
      ...(email.to === AQHA_REGISTRATION_EMAIL ? { maxAttachmentBytes: AQHA_EMAIL_ATTACHMENT_MAX_BYTES } : {}),
    });
  }
  return out;
}

export function submissionSteps(doc: CatalogDocument, horseName = "") {
  const steps = submissionMethods(doc, horseName).flatMap((method) => method.steps);
  if (doc.submission.fax) steps.push(`Fax ${doc.submission.fax}`);
  if (doc.who_signs) steps.push(`Who signs: ${doc.who_signs}`);
  if (doc.notarization_required) steps.push("This form must be notarized.");
  return steps;
}

export type Resolved = Record<string, string>;

const MANUAL_STEP = /signature|\bdate\b/i;

/** Signature and Date lines are signed on the form. They are not missing text-input steps. */
export function isManualPrefillField(field: CatalogField) {
  return !field.stayblz_source && MANUAL_STEP.test(field.label);
}

/** How many catalog fields already have a Stayblz value, and which labels are still blank. */
export function prefillCoverage(doc: CatalogDocument, values: Resolved) {
  const missing: string[] = [];
  let filled = 0;
  let total = 0;
  for (const field of doc.fields) {
    if (isManualPrefillField(field)) continue;
    total += 1;
    const source = field.stayblz_source;
    const value = source ? values[source] : "";
    if (value) filled += 1;
    else missing.push(field.label);
  }
  return { total, filled, missing };
}

export function valueRows(doc: CatalogDocument, values: Resolved) {
  const rows: { label: string; value: string; source: string }[] = [];
  for (const field of doc.fields) {
    const source = field.stayblz_source;
    if (!source) continue;
    const value = values[source];
    if (!value) continue;
    rows.push({ label: field.label, value, source });
  }
  return rows;
}

const CHOICE_FIELDS: Record<string, { value: string; label: string }[]> = {
  "gender (stallion/mare/gelding)": [
    { value: "stallion", label: "Stallion" },
    { value: "mare", label: "Mare" },
    { value: "gelding", label: "Gelding" },
  ],
  "breeding method (live cover/transported/frozen/icsi/embryo...)": [
    { value: "live", label: "Live cover / pasture" },
    { value: "fresh", label: "Fresh semen" },
    { value: "transported", label: "Transported semen" },
    { value: "frozen", label: "Frozen semen" },
    { value: "icsi fresh", label: "ICSI fresh semen" },
    { value: "icsi frozen", label: "ICSI frozen semen" },
  ],
  "breeding method (live cover/transported semen/frozen semen/icsi/embryo in vivo or in vitro)": [
    { value: "live", label: "Live cover / pasture" },
    { value: "fresh", label: "Fresh semen" },
    { value: "transported", label: "Transported semen" },
    { value: "frozen", label: "Frozen semen" },
    { value: "icsi", label: "ICSI" },
    { value: "embryo", label: "Embryo" },
  ],
  "membership selection (3 year/12 month/life)": [
    { value: "36-month", label: "3 Year" },
    { value: "12-month", label: "12 Month" },
    { value: "life", label: "Life" },
  ],
  "part 1: what happened to the certificate (lost / never received / mailed to aqha / mailed to other individual / other)": [
    { value: "lost", label: "I lost the certificate" },
    { value: "never received", label: "I never received the certificate from AQHA" },
    { value: "mailed to aqha", label: "I mailed or delivered the certificate to AQHA" },
    { value: "mailed to", label: "I mailed or delivered the certificate to someone else" },
    { value: "other", label: "Other" },
  ],
  "lifetime embryo enrollment (checkbox)": [
    { value: "lifetime", label: "Lifetime enrollment" },
    { value: "annual", label: "One breeding season" },
  ],
  "location of microchip (left nuchal ligament / right nuchal ligament / upper lip / other)": [
    { value: "left", label: "Left Nuchal Ligament" },
    { value: "right", label: "Right Nuchal Ligament" },
    { value: "lip", label: "Upper Lip" },
    { value: "other", label: "Other" },
  ],
  "color (check one)": [
    { value: "bay", label: "Bay" },
    { value: "bay roan", label: "Bay Roan" },
    { value: "black", label: "Black" },
    { value: "blue roan", label: "Blue Roan" },
    { value: "brown", label: "Brown" },
    { value: "buckskin", label: "Buckskin" },
    { value: "chestnut", label: "Chestnut" },
    { value: "cremello", label: "Cremello" },
    { value: "dun", label: "Dun" },
    { value: "gray", label: "Gray" },
    { value: "grullo", label: "Grullo" },
    { value: "palomino", label: "Palomino" },
    { value: "perlino", label: "Perlino" },
    { value: "red dun", label: "Red Dun" },
    { value: "red roan", label: "Red Roan" },
    { value: "sorrel", label: "Sorrel" },
    { value: "white", label: "White" },
  ],
  "genetic testing selections (dna/pv, panel, hypp, coat color)": [
    { value: "dna/pv", label: "DNA/PV & genetic health panel" },
    { value: "parentage", label: "DNA & parentage verification" },
    { value: "panel", label: "Genetic health panel" },
    { value: "hypp", label: "HYPP test" },
    { value: "coat", label: "Coat color panel" },
  ],
  "demographics: breeding intention": [
    { value: "racing", label: "Racing" },
    { value: "ranch", label: "Ranching / rodeo" },
    { value: "showing", label: "Showing" },
    { value: "timed", label: "Timed events / speed events" },
    { value: "trail", label: "Trail riding / recreation" },
    { value: "other", label: "Other" },
  ],
  "markings: no markings / dorsal stripe / excessive white": [
    { value: "none", label: "No markings" },
    { value: "dorsal", label: "Dorsal stripe" },
    { value: "excessive", label: "Excessive white" },
  ],
  "rush / overnight options": [
    { value: "standard", label: "Standard" },
    { value: "rush", label: "Rush" },
    { value: "overnight us", label: "Overnight mail for U.S." },
    { value: "overnight international", label: "Overnight mail for International" },
    { value: "two day", label: "2-day mailing within the U.S." },
  ],
  "fee selections (stallion fee, per-mare fee, late fee, 12-month membership)": [
    { value: "stallion", label: "Stallion fee" },
    { value: "mare", label: "Mare fee" },
    { value: "late", label: "Late fee" },
    { value: "membership", label: "12-month membership" },
  ],
  "stallion stands south of the equator (checkbox)": [
    { value: "south", label: "South of the equator" },
    { value: "north", label: "North of the equator" },
  ],
  "areas of interest (marketing checkboxes)": [
    { value: "racing", label: "Racing" },
    { value: "showing", label: "Showing" },
    { value: "ranch", label: "Ranch work" },
  ],
  "color - correct horse color": [
    { value: "bay", label: "Bay" },
    { value: "sorrel", label: "Sorrel" },
    { value: "chestnut", label: "Chestnut" },
    { value: "black", label: "Black" },
    { value: "brown", label: "Brown" },
    { value: "gray", label: "Gray" },
    { value: "palomino", label: "Palomino" },
    { value: "buckskin", label: "Buckskin" },
    { value: "dun", label: "Dun" },
    { value: "grullo", label: "Grullo" },
    { value: "red dun", label: "Red Dun" },
    { value: "red roan", label: "Red Roan" },
    { value: "bay roan", label: "Bay Roan" },
    { value: "blue roan", label: "Blue Roan" },
  ],
  "gender - correct horse gender": [
    { value: "stallion", label: "Stallion" },
    { value: "mare", label: "Mare" },
    { value: "gelding", label: "Gelding" },
  ],
};

export function wizardFields(doc: CatalogDocument): WizardField[] {
  return doc.fields.map((field) => {
    const label = field.label;
    const key = label.replace(/\s+/g, " ").trim().toLowerCase();
    const choices = CHOICE_FIELDS[key];
    const signature = /signature|\bdate\b/i.test(label) && !field.stayblz_source;
    const photo = /photo/i.test(label);
    const date = /date|foaled|birthdate/i.test(label);
    const checkbox = /checkbox|check one|selections/i.test(label);
    return {
      label,
      source: field.stayblz_source,
      required: field.required === true,
      input: signature ? "signature" : photo ? "photo" : choices ? "choice" : checkbox ? "checkbox" : date ? "date" : "text",
      ...(choices ? { choices } : {}),
    };
  });
}

export function paymentRequired(doc: CatalogDocument) {
  return doc.registry === "AQHA" && (doc.fees.length > 0 || !!doc.rush_option);
}

export function mailOnly(doc: CatalogDocument) {
  return !EMAIL_FILING[doc.key] && !(doc.submission.methods ?? []).includes("email") && !doc.online_option_url;
}

export function publicFees(doc: CatalogDocument) {
  if (!doc.fees.length) return { fees: [] as { label: string; amountUsd: number | null; memberOrNot: string; sourceUrl: string | null; verifiedOn: string }[], feeNote: "Check current fee" };
  return {
    fees: doc.fees.map((fee) => ({
      label: fee.label,
      amountUsd: typeof fee.amount_usd === "number" ? fee.amount_usd : null,
      memberOrNot: fee.member_or_not ?? "all",
      sourceUrl: fee.source_url ?? null,
      verifiedOn: doc.verified_on,
      ...(fee.note ? { note: fee.note } : {}),
    })),
    feeNote: null as string | null,
  };
}
