import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { PDFCheckBox, PDFDocument, PDFTextField, rgb } from "pdf-lib";
import type { Resolved } from "./registryCatalog";
import type { PrefillCard } from "./registryPrefill";

type MapFile = {
  text: { acroform: string; source: string; label: string }[];
  checks: { acroform: string; source: string; when: string }[];
};

export type FillSignature = {
  method: "typed" | "drawn";
  typedName?: string;
  png?: Buffer;
};

export type FillPayment = {
  method?: string | null;
  card?: PrefillCard;
};

export type FillOptions = {
  fillDate?: boolean;
  signature?: FillSignature | null;
  payment?: FillPayment | null;
};

const assets = JSON.parse(readFileSync(path.resolve(__dirname, "../../data/registry-pdf-assets.json"), "utf8")) as Record<
  string,
  { file: string; sha256: string; formYear: number }
>;

const BLOCKED = /signature|card\s*number|cardholder|exp\.?\s*date|ssn|social security|tax id|cvv|billing zip/i;
const DATE_FIELD = /(?:^|[^a-z])date(?:[^a-z]|$)|mmdd|birthdate|^mm$|^mm_/i;
const CARD_BOXES = ["undefined_4", "undefined_5", "CARD NUMBER", "undefined_6", "undefined_13", "undefined_14", "undefined_15", "undefined_17", "undefined_18", "undefined_19"];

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
  if (values[source]) return values[source];
  const answer = values[`answers.${source}`];
  return answer ?? "";
}

function setText(form: ReturnType<PDFDocument["getForm"]>, name: string, value: string) {
  try {
    const field = form.getField(name);
    if (field instanceof PDFTextField) field.setText(value.slice(0, 120));
  } catch {
    // The stored map can name a field this year's PDF does not have.
  }
}

function checkBox(form: ReturnType<PDFDocument["getForm"]>, name: string) {
  try {
    const field = form.getField(name);
    if (field instanceof PDFCheckBox) field.check();
  } catch {
    // Missing payment boxes stay unchecked.
  }
}

function digits(value: string) {
  return value.replace(/\D/g, "");
}

function fillCard(form: ReturnType<PDFDocument["getForm"]>, card: PrefillCard) {
  const number = digits(card.number ?? "");
  if (number.length >= 13) {
    const groups = [number.slice(0, 4), number.slice(4, 8), number.slice(8, 12), number.slice(12, 16)];
    const names = form.getFields().map((field) => field.getName());
    const boxes = CARD_BOXES.filter((name) => names.includes(name))
      .map((name) => {
        try {
          const field = form.getField(name);
          const x = field.acroField.getWidgets()[0]?.getRectangle().x ?? 0;
          return { name, x };
        } catch {
          return { name, x: 0 };
        }
      })
      .sort((a, b) => a.x - b.x)
      .map((row) => row.name);
    if (boxes.length >= 4) boxes.slice(0, 4).forEach((name, index) => setText(form, name, groups[index] ?? ""));
    else setText(form, "CARD NUMBER", number);
  }
  if (card.exp) setText(form, "EXP DATE MMYY", card.exp.replace(/[^\d]/g, "").slice(0, 4));
  if (card.name) setText(form, "CARDHOLDER NAME", card.name);
  if (card.zip) setText(form, "BILLING ZIP CODE", card.zip);
  if (card.phone) setText(form, "DAYTIME PHONE", card.phone);
  const brand = (card.brand ?? "").toLowerCase();
  if (brand.includes("visa")) {
    checkBox(form, "visa_es_:signature");
    checkBox(form, "visa cc_es_:signature");
  } else if (brand.includes("master") || brand === "mc") {
    checkBox(form, "mc_es_:signature");
    checkBox(form, "mastercard cc_es_:signature");
  } else if (brand.includes("amex") || brand.includes("american")) {
    checkBox(form, "amex_es_:signature");
    checkBox(form, "amex cc_es_:signature");
  } else if (brand.includes("discover")) {
    checkBox(form, "Discover_es_:signature");
    checkBox(form, "discover cc_es_:signature");
  }
}

async function applySignature(pdf: PDFDocument, signature: FillSignature) {
  const form = pdf.getForm();
  const fields = form.getFields().filter((field) => /signature/i.test(field.getName()) && !/visa|mc_|amex|discover|mastercard/i.test(field.getName()));
  if (!fields.length) return;
  const target = fields[0];
  if (signature.method === "typed" && signature.typedName) {
    if (target instanceof PDFTextField) target.setText(signature.typedName.slice(0, 80));
    return;
  }
  if (signature.method !== "drawn" || !signature.png?.length) return;
  const image = await pdf.embedPng(signature.png);
  const widgets = target.acroField.getWidgets();
  const widget = widgets[0];
  if (!widget) return;
  const rect = widget.getRectangle();
  const pageRef = widget.P();
  const page = pdf.getPages().find((item) => item.ref === pageRef) ?? pdf.getPages()[0];
  const scale = Math.min(rect.width / image.width, rect.height / image.height);
  const width = image.width * scale;
  const height = image.height * scale;
  page.drawImage(image, {
    x: rect.x + (rect.width - width) / 2,
    y: rect.y + (rect.height - height) / 2,
    width,
    height,
  });
  page.drawRectangle({ x: rect.x, y: rect.y, width: 0, height: 0, color: rgb(1, 1, 1) });
}

/**
 * Fill a blank AQHA form. Signature, card, tax, and date boxes stay blank unless
 * the owner asked to date, sign, or pay by card on this request. Card numbers are
 * written onto the PDF only and are never stored.
 */
export async function fillRegistryPdf(key: string, values: Resolved, confirmedDates: string[], options: FillOptions = {}) {
  const bytes = blankPdf(key);
  const map = pdfMap(key);
  if (!bytes || !map) return null;
  const pdf = await PDFDocument.load(bytes);
  const form = pdf.getForm();
  const confirmed = new Set(confirmedDates);
  const dateReady = options.fillDate || confirmed.has("form.date") || confirmed.has("today") || confirmed.has("date") || !!values["form.date"];
  for (const row of map.text) {
    if (BLOCKED.test(row.acroform)) continue;
    if (DATE_FIELD.test(row.acroform) && !confirmed.has(row.source) && !dateReady) continue;
    const value = lookup(values, row.source).replace(/[\u0000-\u001f]/g, " ").trim();
    if (!value) continue;
    try {
      const field = form.getField(row.acroform);
      if (field instanceof PDFTextField) field.setText(value.slice(0, 120));
    } catch {
      // A renamed AcroForm field is left blank rather than failing the download.
    }
  }
  for (const [answerKey, answerValue] of Object.entries(values)) {
    if (!answerKey.startsWith("field:")) continue;
    const name = answerKey.slice("field:".length);
    if (BLOCKED.test(name) || !answerValue) continue;
    setText(form, name, answerValue);
  }
  for (const row of map.checks) {
    if (BLOCKED.test(row.acroform)) continue;
    let field;
    try {
      field = form.getField(row.acroform);
    } catch {
      continue;
    }
    if (!(field instanceof PDFCheckBox)) continue;
    const chosen =
      row.source === "choice.rush" ? values["choice.rush"] === "rush" && row.when === "rush"
      : row.source === "choice.overnight" ? values["choice.overnight"] === row.when
      : row.source === "choice.membership" ? values["choice.membership"] === row.when
      : lookup(values, row.source) === row.when;
    if (chosen) field.check();
  }
  const payment = options.payment?.method || values["payment.method"];
  if (payment === "card" && options.payment?.card) fillCard(form, options.payment.card);
  if (options.signature) await applySignature(pdf, options.signature);
  return Buffer.from(await pdf.save());
}
