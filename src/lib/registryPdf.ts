import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { PDFCheckBox, PDFDocument, PDFName, PDFTextField, StandardFonts, rgb } from "pdf-lib";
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
  signedRoles?: string[];
  signedSpotIds?: string[];
  roleSignatures?: { who: string; signature: FillSignature }[];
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

function spotsOverlap(a: MapSignature, b: MapSignature) {
  if (a.page !== b.page) return false;
  const overlapX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const overlapY = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return overlapX > 12 && overlapY > 4;
}

export function signatureSpots(key: string): MapSignature[] {
  const spots = [...(pdfMap(key)?.signatures ?? (key === "aqha_international_registration_application" ? INTERNATIONAL_SIGNATURE_SPOTS : []))];
  if (key === "aqha_transfer_report" && !spots.some((spot) => spot.id === "buyer")) {
    spots.push({ id: "buyer", who: "Buyer", owner: false, page: 1, x: 330, y: 382, width: 200, height: 16 });
  }
  const kept: MapSignature[] = [];
  for (const spot of spots) {
    if (kept.some((prior) => prior.id === spot.id || spotsOverlap(prior, spot))) continue;
    kept.push(spot);
  }
  return kept;
}

function roleKey(value: string) {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, " ");
}

function ownerish(value: string) {
  return /^(owner|payer|record owner|person agreeing to pay expenses|stallion owner)$/.test(roleKey(value));
}

function rolesMatch(left: string, right: string) {
  const a = roleKey(left);
  const b = roleKey(right);
  if (!a || !b) return false;
  if (a === b) return true;
  return ownerish(a) && ownerish(b);
}

function roleSigned(options: FillOptions, who: string, id: string) {
  if (!options.signature) return false;
  const roles = (options.signedRoles ?? []).map((item) => item.trim()).filter(Boolean);
  const ids = new Set((options.signedSpotIds ?? []).map((item) => item.trim()).filter(Boolean));
  if (ids.size || roles.length) return ids.has(id) || roles.some((role) => rolesMatch(role, who) || rolesMatch(role, id));
  return id === "owner" || id === "seller" || id === "payer";
}

function spotWasSigned(spot: MapSignature, options: FillOptions, payment?: string | null) {
  const cardholder = /cardholder/i.test(spot.who) || /cardholder/i.test(spot.id);
  if (cardholder && payment !== "card") return false;
  const roles = (options.signedRoles ?? []).map((item) => item.trim()).filter(Boolean);
  const ids = new Set((options.signedSpotIds ?? []).map((id) => id.trim()).filter(Boolean));
  if (ids.size || roles.length) {
    if (ids.has(spot.id)) return true;
    return roles.some((role) => rolesMatch(role, spot.who) || rolesMatch(role, spot.id));
  }
  if (cardholder) return payment === "card";
  return spot.owner;
}

export function signerNameFor(key: string, values: Resolved, options: FillOptions = {}) {
  const payment = options.payment?.method || values["payment.method"];
  const signed = signatureSpots(key).filter((spot) => spotWasSigned(spot, options, payment) && !/cardholder/i.test(spot.who));
  const spot = signed[0];
  if (!spot) return values["owner.full_name"] || "";
  if (/lessee/i.test(spot.who) || spot.id === "lessee") return values["lease.lessee_name"] || values["buyer.full_name"] || "";
  if (/buyer/i.test(spot.who) || spot.id === "buyer") return values["buyer.full_name"] || "";
  if (/secondary/i.test(spot.who)) return values["duplicate.secondary_name"] || "";
  return values["owner.full_name"] || "";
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

const COLOR_OPTIONS: Record<string, string> = {
  bay: "Option1",
  "bay roan": "Option2",
  black: "Option3",
  "blue roan": "Option4",
  brown: "Option5",
  buckskin: "Option6",
  chestnut: "Option7",
  cremello: "Option8",
  dun: "Option9",
  gray: "Option10",
  grey: "Option10",
  grullo: "Option11",
  palomino: "Option12",
  perlino: "Option13",
  "red dun": "Option14",
  "red roan": "Option15",
  sorrel: "Option16",
  white: "Option17",
};

function selectColor(form: ReturnType<PDFDocument["getForm"]>, color: string) {
  const want = COLOR_OPTIONS[color.trim().toLowerCase()];
  if (!want) return;
  try {
    const field = form.getCheckBox("Colors");
    for (const widget of field.acroField.getWidgets()) {
      const on = widget.getOnValue();
      widget.setAppearanceState(on && on.toString() === `/${want}` ? on : PDFName.of("Off"));
    }
    field.acroField.dict.set(PDFName.of("V"), PDFName.of(want));
  } catch {
    // A form without the color row stays blank.
  }
}

async function paintSelectedColor(pdf: PDFDocument, color: string) {
  const want = COLOR_OPTIONS[color.trim().toLowerCase()];
  if (!want) return;
  try {
    const field = pdf.getForm().getCheckBox("Colors");
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    for (const widget of field.acroField.getWidgets()) {
      const on = widget.getOnValue();
      if (!on || on.toString() !== `/${want}`) continue;
      const rect = widget.getRectangle();
      const page = pdf.getPages().find((item) => item.ref === widget.P()) ?? pdf.getPages()[0];
      page.drawText("X", { x: rect.x + 0.5, y: rect.y + 0.4, size: 7, font, color: rgb(0.05, 0.05, 0.08) });
    }
  } catch {
    // Painted later with the other boxes when the widget state stuck.
  }
}

async function paintCheckedBoxes(pdf: PDFDocument, names: string[]) {
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const form = pdf.getForm();
  for (const name of names) {
    try {
      const field = form.getCheckBox(name);
      for (const widget of field.acroField.getWidgets()) {
        const rect = widget.getRectangle();
        const page = pdf.getPages().find((item) => item.ref === widget.P()) ?? pdf.getPages()[0];
        page.drawText("X", {
          x: rect.x + 1,
          y: rect.y + 0.5,
          size: Math.max(6, Math.min(8, rect.height)),
          font,
          color: rgb(0.05, 0.05, 0.08),
        });
      }
    } catch {
      // A missing box stays blank.
    }
  }
}

async function paintForm(pdf: PDFDocument) {
  const form = pdf.getForm();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const pages = pdf.getPages();
  for (const field of form.getFields()) {
    for (const widget of field.acroField.getWidgets()) {
      const rect = widget.getRectangle();
      const page = pages.find((item) => item.ref === widget.P()) ?? pages[0];
      if (field instanceof PDFTextField) {
        if (/signature/i.test(field.getName()) && !/visa|master|amex|discover/i.test(field.getName())) continue;
        const value = (field.getText() ?? "").replace(/[^\S\n]+/g, " ").trim();
        if (!value) continue;
        const size = Math.max(7, Math.min(10, rect.height - 4));
        const y = rect.y + Math.max(2, (rect.height - size) / 2);
        if (field.isCombed() && field.getMaxLength()) {
          const cells = field.getMaxLength() ?? value.length;
          const cell = rect.width / cells;
          for (let index = 0; index < Math.min(value.length, cells); index += 1) {
            page.drawText(value[index], {
              x: rect.x + index * cell + Math.max(1, (cell - size * 0.6) / 2),
              y,
              size,
              font,
              color: rgb(0.05, 0.05, 0.08),
            });
          }
          continue;
        }
        page.drawText(value.slice(0, 90), {
          x: rect.x + 2,
          y,
          size,
          font,
          color: rgb(0.05, 0.05, 0.08),
        });
      } else if (field instanceof PDFCheckBox && field.isChecked()) {
        const state = widget.getAppearanceState()?.toString() ?? "";
        if (field.acroField.getWidgets().length > 1 && (!state || state === "/Off")) continue;
        page.drawText("X", {
          x: rect.x + 1,
          y: rect.y + 0.5,
          size: Math.max(6, Math.min(8, rect.height)),
          font,
          color: rgb(0.05, 0.05, 0.08),
        });
      }
    }
  }
}

async function paintTransferInterests(pdf: PDFDocument, values: Resolved) {
  const current = `${lookup(values, "choice.interests")} ${values["choice.interests"] ?? ""}`.toLowerCase();
  if (!current.trim()) return;
  const page = pdf.getPages()[1];
  if (!page) return;
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const marks: { when: string; x: number; y: number }[] = [
    { when: "racing", x: 60, y: 886 },
    { when: "showing", x: 60, y: 871 },
    { when: "ranch", x: 60, y: 901 },
  ];
  for (const mark of marks) {
    if (!current.includes(mark.when)) continue;
    page.drawText("X", { x: mark.x, y: mark.y, size: 8, font, color: rgb(0.05, 0.05, 0.08) });
  }
}

async function finalPdf(pdf: PDFDocument) {
  const baked = await pdf.save({ useObjectStreams: false });
  const filled = await PDFDocument.load(baked);
  const out = await PDFDocument.create();
  const pages = await out.embedPdf(filled, filled.getPageIndices());
  for (const page of pages) {
    const next = out.addPage([page.width, page.height]);
    next.drawPage(page);
  }
  return Buffer.from(await out.save({ useObjectStreams: false }));
}

async function stampSpot(pdf: PDFDocument, spot: MapSignature, signature: FillSignature) {
  const pages = pdf.getPages();
  const page = pages[spot.page - 1] ?? pages[0];
  if (signature.method === "typed" && signature.typedName) {
    const font = await pdf.embedFont(StandardFonts.TimesRomanItalic);
    page.drawText(signature.typedName.slice(0, 80), {
      x: spot.x + 4,
      y: spot.y + 3,
      size: Math.min(12, Math.max(9, spot.height - 4)),
      font,
      color: rgb(0.08, 0.12, 0.2),
    });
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

async function applySignature(pdf: PDFDocument, key: string, signature: FillSignature, paymentMethod: string | null | undefined, options: FillOptions) {
  const seen = new Set<string>();
  const spots = signatureSpots(key).filter((spot) => {
    if (!spotWasSigned(spot, options, paymentMethod)) return false;
    const stampKey = `${spot.page}:${spot.id}`;
    if (seen.has(stampKey)) return false;
    seen.add(stampKey);
    return true;
  });
  if (spots.length) {
    for (const spot of spots) {
      const role = (options.roleSignatures ?? []).find((row) => rolesMatch(row.who, spot.who) || rolesMatch(row.who, spot.id));
      await stampSpot(pdf, spot, role?.signature ?? signature);
    }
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
  if (key === "aqha_stallion_breeding_report" && !values["choice.fees"]) values["choice.fees"] = "stallion";
  if (key === "aqha_stallion_breeding_report" && values["breeding.mare_name"] && !/mare/.test(values["choice.fees"] ?? "")) {
    values["choice.fees"] = `${values["choice.fees"]} mare`.trim();
  }
  if (key === "aqha_duplicate_certificate" && !values["choice.fees"]) values["choice.fees"] = "duplicate";
  if (key === "aqha_registration_lease_form" && !values["choice.fees"]) values["choice.fees"] = "lease";
  if (key === "aqha_corrected_certificate" && !values["choice.fees"]) values["choice.fees"] = "correction";
  const confirmed = new Set(confirmedDates);
  const dateReady = options.fillDate || confirmed.has("form.date") || confirmed.has("today") || confirmed.has("date") || !!values["form.date"];
  for (const row of map.text) {
    if (BLOCKED.test(row.acroform)) continue;
    if (DATE_FIELD.test(row.acroform) && !row.part && !confirmed.has(row.source) && !dateReady && row.source === "form.date") continue;
    if (key === "aqha_registration_lease_form" && row.acroform === "DATE" && !roleSigned(options, "Owner", "owner")) continue;
    if (key === "aqha_registration_lease_form" && row.acroform === "DATE_2" && !roleSigned(options, "Lessee", "lessee")) continue;
    if (key === "aqha_embryo_transfer_enrollment" && row.acroform === "DATE" && !roleSigned(options, "Person agreeing to pay expenses", "payer")) continue;
    if (key === "aqha_embryo_transfer_enrollment" && row.acroform === "Breeding Year" && values["embryo.lifetime"] === "lifetime" && !values["embryo.year"]) continue;
    const value = lookup(values, row.source);
    if (!value) continue;
    try {
      writeMappedValue(form, row, value);
    } catch {
      // A renamed AcroForm field is left blank rather than failing the download.
    }
  }
  fillSplitDates(key, form, values);
  if (key === "aqha_registration_lease_form") {
    const ownerId = lookup(values, "owner.member_id");
    const lesseeId = lookup(values, "lease.lessee_member_id");
    setText(form, "AQHA MEMBER ID", ownerId);
    setText(form, "AQHA MEMBER ID_3", ownerId);
    setText(form, "AQHA MEMBER ID_2", lesseeId);
    setText(form, "AQHA MEMBER ID_4", lesseeId);
  }
  if (key === "aqha_embryo_transfer_enrollment" && values["embryo.year"] && !(values["embryo.lifetime"] === "lifetime" && !lookup(values, "embryo.year"))) {
    const year = String(values["embryo.year"]).replace(/\D/g, "").slice(0, 4);
    if (year.length === 4) setText(form, "Breeding Year", year);
  }
  for (const [answerKey, answerValue] of Object.entries(values)) {
    if (!answerKey.startsWith("field:")) continue;
    const name = answerKey.slice("field:".length);
    if (BLOCKED.test(name) || !answerValue) continue;
    setText(form, name, answerValue);
  }
  const checkedBoxes: string[] = [];
  for (const row of map.checks) {
    if (BLOCKED.test(row.acroform)) continue;
    let field;
    try {
      field = form.getField(row.acroform);
    } catch {
      continue;
    }
    if (!(field instanceof PDFCheckBox)) continue;
    if (chosenCheck(values, row)) {
      field.check();
      checkedBoxes.push(row.acroform);
    }
  }
  const payment = options.payment?.method || values["payment.method"];
  if (payment === "card" && options.payment?.card) fillCard(form, options.payment.card);
  if (key === "aqha_registration_application") selectColor(form, values["horse.color"] ?? "");
  if (key === "aqha_transfer_report") {
    try {
      form.getCheckBox("TRANSFER FEE").check();
    } catch {
      // The fee box is optional on older copies of the form.
    }
  }
  if (options.signature) await applySignature(pdf, key, options.signature, payment, options);
  try {
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    form.updateFieldAppearances(font);
  } catch {
    // Appearance streams are optional; painted text below is what the download shows.
  }
  await paintForm(pdf);
  await paintCheckedBoxes(pdf, checkedBoxes.filter((name) => {
    try {
      return !pdf.getForm().getCheckBox(name).isChecked();
    } catch {
      return true;
    }
  }));
  if (key === "aqha_registration_application") await paintSelectedColor(pdf, values["horse.color"] ?? "");
  if (key === "aqha_transfer_report") await paintTransferInterests(pdf, values);
  return finalPdf(pdf);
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
  return Buffer.from(await pdf.save({ useObjectStreams: false }));
}

export const INTERNATIONAL_SIGNATURE_SPOTS: MapSignature[] = [
  { id: "owner", who: "Owner", owner: true, page: 1, x: 48, y: 56, width: 280, height: 28, field: "Signature of Owner or Authorized Agent" },
];
