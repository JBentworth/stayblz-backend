import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { PDFCheckBox, PDFDocument, PDFTextField } from "pdf-lib";
import type { Resolved } from "./registryCatalog";
import { stampMarkings, type HorseMarkings } from "./markings";

type MapFile = {
  text: { acroform: string; source: string; label: string }[];
  checks: { acroform: string; source: string; when: string }[];
};

const assets = JSON.parse(readFileSync(path.resolve(__dirname, "../../data/registry-pdf-assets.json"), "utf8")) as Record<
  string,
  { file: string; sha256: string; formYear: number }
>;

const BLOCKED = /signature|card\s*number|cardholder|exp\.?\s*date|ssn|social security|tax id|cvv|billing zip|^undefined/i;
const DATE_FIELD = /date|mmdd|birthdate|^mm$|^mm_/i;

export function pdfAsset(key: string) {
  return assets[key] ?? null;
}

export function pdfMap(key: string): MapFile | null {
  const asset = assets[key];
  if (!asset) return null;
  return JSON.parse(readFileSync(path.resolve(__dirname, `../../data/registry-pdf-maps/${key}.json`), "utf8")) as MapFile;
}

export function blankPdf(key: string) {
  const asset = assets[key];
  if (!asset) return null;
  const bytes = readFileSync(path.resolve(__dirname, "../../", asset.file));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== asset.sha256) throw new Error(`Registry PDF ${key} does not match its recorded sha256.`);
  return bytes;
}

export async function acroformNames(key: string) {
  const bytes = blankPdf(key);
  if (!bytes) return [];
  const pdf = await PDFDocument.load(bytes);
  return pdf.getForm().getFields().map((field) => field.getName());
}

function lookup(values: Resolved, source: string) {
  if (source.startsWith("proposed_names.")) {
    const index = Number(source.slice("proposed_names.".length));
    return (values.proposed_names ?? "").split("\n")[index] ?? "";
  }
  return values[source] ?? "";
}

/**
 * Fill a blank AQHA form. Signature, card, tax, and date boxes stay blank.
 * Rush, overnight, and membership boxes change only when the owner chose them.
 */
export async function fillRegistryPdf(key: string, values: Resolved, confirmedDates: string[], confirmedMarkings?: HorseMarkings | null) {
  const bytes = blankPdf(key);
  const map = pdfMap(key);
  if (!bytes || !map) return null;
  const pdf = await PDFDocument.load(bytes);
  const form = pdf.getForm();
  const confirmed = new Set(confirmedDates);
  for (const row of map.text) {
    if (BLOCKED.test(row.acroform)) continue;
    if (DATE_FIELD.test(row.acroform) && !confirmed.has(row.source)) continue;
    const value = lookup(values, row.source).replace(/[\u0000-\u001f]/g, " ").trim();
    if (!value) continue;
    const field = form.getField(row.acroform);
    if (field instanceof PDFTextField) field.setText(value.slice(0, 120));
  }
  for (const row of map.checks) {
    if (BLOCKED.test(row.acroform)) continue;
    const field = form.getField(row.acroform);
    if (!(field instanceof PDFCheckBox)) continue;
    const chosen =
      row.source === "choice.rush" ? values["choice.rush"] === "rush" && row.when === "rush"
      : row.source === "choice.overnight" ? values["choice.overnight"] === row.when
      : row.source === "choice.membership" ? values["choice.membership"] === row.when
      : lookup(values, row.source) === row.when;
    if (chosen) field.check();
  }
  if (key === "aqha_registration_application" && confirmedMarkings) stampMarkings(pdf, confirmedMarkings);
  return Buffer.from(await pdf.save());
}
