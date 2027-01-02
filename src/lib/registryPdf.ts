import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { PDFCheckBox, PDFDocument, PDFTextField, StandardFonts, rgb } from "pdf-lib";
import type { Resolved } from "./registryCatalog";
import { parseDateRange, parseFormDate } from "./registryAnswers";
import type { PrefillCard } from "./registryPrefill";

export type MapText = { acroform: string; source: string; label: string; part?: "month" | "day" | "year" | "mdy" };
export type MapCheck = { acroform: string; source: string; when: string };
export type MapSignature = {
  id: string;
  who: string;
  owner: boolean;
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
  field?: string;
};

type MapFile = {
  text: MapText[];
  checks: MapCheck[];
  signatures?: MapSignature[];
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
const CARD_BRAND = /visa|mc_|amex|discover|mastercard/i;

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

export function signatureSpots(key: string): MapSignature[] {
  return pdfMap(key)?.signatures ?? [];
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

function fieldBox(form: ReturnType<PDFDocument["getForm"]>, name: string) {
  try {
    const field = form.getField(name);
    const widget = field.acroField.getWidgets()[0];
    const rect = widget?.getRectangle();
    if (!rect) return null;
    return { name, field, x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  } catch {
    return null;
  }
}

/** Card number boxes sit on one row beside CARD NUMBER. Date boxes reuse undefined_* names and must never receive card digits. */
function cardNumberBoxes(form: ReturnType<PDFDocument["getForm"]>) {
  const anchor = fieldBox(form, "CARD NUMBER");
  const names = form.getFields().map((field) => field.getName());
  if (anchor) {
    const row = names
      .map((name) => fieldBox(form, name))
      .filter((box): box is NonNullable<typeof box> => {
        if (!box || !(box.field instanceof PDFTextField)) return false;
        if (Math.abs(box.y - anchor.y) > 3) return false;
        if (Math.abs(box.width - anchor.width) > 8) return false;
        if (box.height < 12) return false;
        return true;
      })
      .sort((a, b) => a.x - b.x);
    if (row.length >= 4) return row.slice(0, 4);
  }
  return [];
}

function fillCard(form: ReturnType<PDFDocument["getForm"]>, card: PrefillCard) {
  const number = digits(card.number ?? "");
  if (number.length >= 13) {
    const groups = [number.slice(0, 4), number.slice(4, 8), number.slice(8, 12), number.slice(12, 16)];
    const boxes = cardNumberBoxes(form);
    if (boxes.length >= 4) boxes.forEach((box, index) => setText(form, box.name, groups[index] ?? ""));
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
  for (const name of form.getFields().map((field) => field.getName())) {
    if (/^check box[1-5]$/i.test(name) || name === "card") {
      // Brand boxes on lease/embryo/duplicate/transfer are unnamed Check BoxN / card widgets.
    }
  }
  const brandBoxes = form.getFields().filter((field) => field instanceof PDFCheckBox && (/^check box[1-5]$/i.test(field.getName()) || field.getName() === "card"));
  if (brandBoxes.length) {
    const ordered = brandBoxes
      .map((field) => {
        const rect = field.acroField.getWidgets()[0]?.getRectangle();
        return { field, x: rect?.x ?? 0 };
      })
      .sort((a, b) => a.x - b.x);
    const index = brand.includes("master") || brand === "mc" ? 1 : brand.includes("amex") || brand.includes("american") ? 2 : brand.includes("discover") ? 3 : 0;
    const target = ordered[index]?.field;
    if (target instanceof PDFCheckBox) target.check();
  }
}

function writeMappedValue(form: ReturnType<PDFDocument["getForm"]>, row: MapText, raw: string) {
  const value = raw.replace(/[\u0000-\u001f]/g, " ").trim();
  if (!value) return;
  if (row.part) {
    const parsed = parseFormDate(value);
    if (!parsed) return;
    const piece = row.part === "month" ? parsed.month : row.part === "day" ? parsed.day : row.part === "year" ? parsed.year : parsed.mdy;
    setText(form, row.acroform, piece);
    return;
  }
  setText(form, row.acroform, value);
}

function chosenCheck(values: Resolved, row: MapCheck) {
  if (row.source === "choice.rush") return values["choice.rush"] === "rush" && row.when === "rush";
  if (row.source === "choice.overnight") return values["choice.overnight"] === row.when;
  if (row.source === "choice.membership") return values["choice.membership"] === row.when;
  const current = lookup(values, row.source).trim().toLowerCase();
  if (!current) return false;
  if (row.when === "*") return true;
  if (current === row.when.toLowerCase()) return true;
  if (current.includes(row.when.toLowerCase())) return true;
  return false;
}

async function ensureSignatureFields(pdf: PDFDocument, spots: MapSignature[]) {
  const form = pdf.getForm();
  const pages = pdf.getPages();
  for (const spot of spots) {
    const name = spot.field || `${spot.who} signature`;
    try {
      form.getField(name);
      continue;
    } catch {
      // Printed signature lines on several AQHA forms have no AcroForm widget.
    }
    try {
      const field = form.createTextField(name);
      const page = pages[spot.page - 1] ?? pages[0];
      field.addToPage(page, { x: spot.x, y: spot.y, width: spot.width, height: spot.height, borderWidth: 0 });
    } catch {
      // A form that rejects a new widget still receives a drawn signature below.
    }
  }
}

async function stampSpot(pdf: PDFDocument, spot: MapSignature, signature: FillSignature) {
  const pages = pdf.getPages();
  const page = pages[spot.page - 1] ?? pages[0];
  if (signature.method === "typed" && signature.typedName) {
    const font = await pdf.embedFont(StandardFonts.TimesRomanItalic);
    page.drawText(signature.typedName.slice(0, 80), {
      x: spot.x + 4,
      y: spot.y + 4,
      size: Math.min(14, Math.max(9, spot.height - 4)),
      font,
      color: rgb(0.08, 0.12, 0.2),
    });
    try {
      const field = pdf.getForm().getField(spot.field || `${spot.who} signature`);
      if (field instanceof PDFTextField) field.setText(signature.typedName.slice(0, 80));
    } catch {
      // Drawn ink is enough when the widget cannot hold text.
    }
    return;
  }
  if (signature.method !== "drawn" || !signature.png?.length) return;
  const image = await pdf.embedPng(signature.png);
  const scale = Math.min(spot.width / image.width, spot.height / image.height);
  const width = image.width * scale;
  const height = image.height * scale;
  page.drawImage(image, {
    x: spot.x + (spot.width - width) / 2,
    y: spot.y + (spot.height - height) / 2,
    width,
    height,
  });
}

async function applySignature(pdf: PDFDocument, key: string, signature: FillSignature, paymentMethod?: string | null) {
  const map = pdfMap(key);
  const spots = (map?.signatures ?? []).filter((spot) => spot.owner || (paymentMethod === "card" && /cardholder/i.test(spot.who)));
  if (spots.length) {
    await ensureSignatureFields(pdf, map?.signatures ?? []);
    for (const spot of spots) await stampSpot(pdf, spot, signature);
    return;
  }
  const form = pdf.getForm();
  const fields = form.getFields().filter((field) => /signature/i.test(field.getName()) && !CARD_BRAND.test(field.getName()) && !/assign a name/i.test(field.getName()));
  if (!fields.length) return;
  const target = fields.find((field) => !/cardholder/i.test(field.getName())) ?? fields[0];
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
}

function fillSplitDates(key: string, form: ReturnType<PDFDocument["getForm"]>, values: Resolved) {
  if (key === "aqha_transfer_report") {
    const sale = parseFormDate(values["sale.date"] ?? "");
    if (sale) {
      setText(form, "DATE POSESSION OF HORSE ACTUALLY CHANGED MMDDYYYY", sale.month);
      setText(form, "undefined_5", sale.day);
      setText(form, "undefined_6", sale.year);
    }
    const birth = parseFormDate(values["horse.foaling_date"] ?? "");
    if (birth) {
      setText(form, "BIRTHDATE MMDDYYYY", birth.month);
      setText(form, "undefined_3", birth.day);
      setText(form, "undefined_4", birth.year);
    }
  }
  if (key === "aqha_registration_application") {
    const birth = parseFormDate(values["horse.foaling_date"] ?? "");
    if (birth) {
      setText(form, "MM", birth.month);
      setText(form, "undefined_2", birth.day);
      setText(form, "undefined", birth.year);
    }
    const cover = parseFormDate(values["breeding.cover_dates"] ?? "");
    if (cover) {
      setText(form, "MM_2", cover.month);
      setText(form, "undefined_3", cover.day);
      setText(form, "undefined_4", cover.year);
    }
  }
  if (key === "aqha_registration_lease_form") {
    const lease = parseDateRange(values["lease.dates"] ?? "");
    if (lease) {
      const start = parseFormDate(lease.start);
      const end = parseFormDate(lease.end);
      if (start) {
        setText(form, "undefined", start.month);
        setText(form, "undefined_2", start.day);
        setText(form, "TO", start.year);
      }
      if (end) {
        setText(form, "undefined_3", end.month);
        setText(form, "undefined_4", end.day);
        setText(form, "undefined 5", end.year);
      }
    }
  }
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
    if (DATE_FIELD.test(row.acroform) && !row.part && !confirmed.has(row.source) && !dateReady && row.source === "form.date") continue;
    const value = lookup(values, row.source);
    if (!value) continue;
    try {
      writeMappedValue(form, row, value);
    } catch {
      // A renamed AcroForm field is left blank rather than failing the download.
    }
  }
  fillSplitDates(key, form, values);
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
    if (chosenCheck(values, row)) field.check();
  }
  const payment = options.payment?.method || values["payment.method"];
  if (payment === "card" && options.payment?.card) fillCard(form, options.payment.card);
  if (map.signatures?.length) await ensureSignatureFields(pdf, map.signatures);
  if (options.signature) await applySignature(pdf, key, options.signature, payment);
  try {
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    form.updateFieldAppearances(font);
  } catch {
    // Appearance streams are optional; field values are still stored.
  }
  return Buffer.from(await pdf.save());
}

export async function valuesPdf(input: { title: string; horseName: string; rows: { label: string; value: string }[]; signature?: FillSignature | null }) {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([612, 792]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const italic = await pdf.embedFont(StandardFonts.TimesRomanItalic);
  page.drawText(input.title.slice(0, 80), { x: 48, y: 740, size: 16, font });
  page.drawText(input.horseName.slice(0, 80), { x: 48, y: 718, size: 12, font });
  let y = 690;
  for (const row of input.rows.slice(0, 28)) {
    page.drawText(`${row.label}: ${row.value}`.slice(0, 95), { x: 48, y, size: 10, font });
    y -= 16;
    if (y < 120) break;
  }
  page.drawText("Signature of Owner or Authorized Agent", { x: 48, y: 88, size: 10, font });
  const form = pdf.getForm();
  const field = form.createTextField("Signature of Owner or Authorized Agent");
  field.addToPage(page, { x: 48, y: 56, width: 280, height: 28, borderWidth: 0 });
  if (input.signature?.method === "typed" && input.signature.typedName) {
    page.drawText(input.signature.typedName.slice(0, 80), { x: 52, y: 64, size: 16, font: italic });
    field.setText(input.signature.typedName.slice(0, 80));
  } else if (input.signature?.method === "drawn" && input.signature.png?.length) {
    const image = await pdf.embedPng(input.signature.png);
    const scale = Math.min(280 / image.width, 28 / image.height);
    page.drawImage(image, { x: 48, y: 56, width: image.width * scale, height: image.height * scale });
  }
  return Buffer.from(await pdf.save());
}

export const INTERNATIONAL_SIGNATURE_SPOTS: MapSignature[] = [
  { id: "owner", who: "You", owner: true, page: 1, x: 48, y: 56, width: 280, height: 28, field: "Signature of Owner or Authorized Agent" },
];
