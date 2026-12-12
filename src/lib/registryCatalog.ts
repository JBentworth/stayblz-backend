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

export type CatalogField = { label: string; stayblz_source: string | null; required?: boolean | null };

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

export function submissionSteps(doc: CatalogDocument) {
  const steps: string[] = [];
  const online = doc.online_option_url || null;
  if (online && doc.submission.methods?.includes("online")) steps.push(`File online at ${online}`);
  if (doc.submission.mail_address) steps.push(`Mail to ${doc.submission.mail_address}`);
  if (doc.submission.fax) steps.push(`Fax ${doc.submission.fax}`);
  if (doc.submission.email && !/not documented/i.test(doc.submission.email)) steps.push(`Email ${doc.submission.email}`);
  if (doc.who_signs) steps.push(`Who signs: ${doc.who_signs}`);
  if (doc.notarization_required) steps.push("This form must be notarized.");
  if (/original certificate/i.test(doc.submission.notes ?? "")) steps.push("Include the original Certificate of Registration.");
  return steps;
}

export type Resolved = Record<string, string>;

/** How many catalog fields already have a Stayblz value, and which labels are still blank. */
export function prefillCoverage(doc: CatalogDocument, values: Resolved) {
  const missing: string[] = [];
  let filled = 0;
  for (const field of doc.fields) {
    const source = field.stayblz_source;
    const value = source ? values[source] : "";
    if (value) filled += 1;
    else missing.push(field.label);
  }
  return { total: doc.fields.length, filled, missing };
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
