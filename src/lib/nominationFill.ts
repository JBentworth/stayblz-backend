/**
 * Fills a nomination form from horse and owner facts.
 * Card numbers, tax ids, and signatures are never taken from stored data.
 * A drawn signature may be painted on the kit once; it is not kept.
 */
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";

export const FILL_KEYS = [
  "horseName",
  "sire",
  "dam",
  "foalYear",
  "color",
  "sex",
  "registrationNumber",
  "ownerName",
  "ownerAddress",
  "ownerPhone",
  "ownerEmail",
] as const;

export type FillKey = (typeof FILL_KEYS)[number];
export type FillFacts = Record<FillKey, string>;
export type FillStrategy = "acroform" | "overlay" | "sheet";

export type MappedField = {
  key: FillKey;
  acroName?: string;
  page?: number;
  x?: number;
  y?: number;
  size?: number;
};

export type FormTemplate = {
  strategy: FillStrategy;
  fields: MappedField[];
  mailMethod: "" | "mail" | "certified" | "registered" | "email" | "fax";
  contactEmail: string;
  contactFax: string;
};

export type CoverSheet = {
  payableTo: string | null;
  addressLines: string[];
  payeeVerified: boolean;
  deadlineLabel: string | null;
  dueOn: string | null;
  amountCents: number | null;
  certifiedMail: boolean;
  email: string | null;
  fax: string | null;
};

const BLOCKED = /card|cvv|cvc|ssn|social|tax|ein|itin|signature|signer|account|routing|iban/i;

export function isBlockedField(name: string) {
  return BLOCKED.test(name);
}

export function emptyFacts(): FillFacts {
  return {
    horseName: "",
    sire: "",
    dam: "",
    foalYear: "",
    color: "",
    sex: "",
    registrationNumber: "",
    ownerName: "",
    ownerAddress: "",
    ownerPhone: "",
    ownerEmail: "",
  };
}

/** Stored facts for an allowed key. Blocked keys are always blank. */
export function factFor(key: string, facts: FillFacts) {
  if (isBlockedField(key) || !(FILL_KEYS as readonly string[]).includes(key)) return "";
  return facts[key as FillKey] ?? "";
}

export function parseFieldMap(value: unknown): { fields: MappedField[] } {
  const body = value && typeof value === "object" ? (value as { fields?: unknown }) : {};
  const list = Array.isArray(body.fields) ? body.fields : Array.isArray(value) ? value : [];
  const fields: MappedField[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") throw new Error("field");
    const row = item as Record<string, unknown>;
    const key = typeof row.key === "string" ? row.key : "";
    if (isBlockedField(key) || !(FILL_KEYS as readonly string[]).includes(key)) throw new Error("blocked");
    const acroName = typeof row.acroName === "string" ? row.acroName.trim() : "";
    if (acroName && isBlockedField(acroName)) throw new Error("blocked");
    fields.push({
      key: key as FillKey,
      ...(acroName ? { acroName } : {}),
      ...(Number.isFinite(Number(row.page)) ? { page: Number(row.page) } : {}),
      ...(Number.isFinite(Number(row.x)) ? { x: Number(row.x) } : {}),
      ...(Number.isFinite(Number(row.y)) ? { y: Number(row.y) } : {}),
      ...(Number.isFinite(Number(row.size)) ? { size: Number(row.size) } : {}),
    });
  }
  return { fields };
}

export function chooseStrategy(input: { template: FormTemplate | null; acroNames: string[]; acroFailed: boolean }): FillStrategy {
  if (input.acroFailed || !input.template) return "sheet";
  if (input.template.strategy === "acroform" && input.template.fields.some((field) => field.acroName && input.acroNames.includes(field.acroName))) {
    return "acroform";
  }
  if (input.template.strategy === "overlay" && input.template.fields.some((field) => Number.isFinite(field.x) && Number.isFinite(field.y))) {
    return "overlay";
  }
  return "sheet";
}

async function acroNames(bytes: Buffer) {
  try {
    const pdf = await PDFDocument.load(bytes);
    return pdf.getForm().getFields().map((field) => field.getName());
  } catch {
    return [];
  }
}

async function tryAcro(bytes: Buffer, template: FormTemplate, facts: FillFacts) {
  const pdf = await PDFDocument.load(bytes);
  const form = pdf.getForm();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const names = new Set(form.getFields().map((field) => field.getName()));
  for (const field of template.fields) {
    if (!field.acroName || !names.has(field.acroName) || isBlockedField(field.acroName)) continue;
    const value = factFor(field.key, facts);
    try {
      form.getTextField(field.acroName).setText(value);
    } catch {
      continue;
    }
  }
  form.updateFieldAppearances(font);
  form.flatten();
  return Buffer.from(await pdf.save());
}

async function tryOverlay(bytes: Buffer, template: FormTemplate, facts: FillFacts) {
  const pdf = await PDFDocument.load(bytes);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const pages = pdf.getPages();
  for (const field of template.fields) {
    if (!Number.isFinite(field.x) || !Number.isFinite(field.y) || isBlockedField(field.key)) continue;
    const page = pages[field.page ?? 0];
    if (!page) continue;
    page.drawText(factFor(field.key, facts), { x: field.x, y: field.y, size: field.size ?? 10, font, color: rgb(0, 0, 0) });
  }
  return Buffer.from(await pdf.save());
}

function money(cents: number | null) {
  if (cents == null) return "";
  return `$${(cents / 100).toFixed(2)}`;
}

async function detailsPage(facts: FillFacts, cover: CoverSheet, signature: Buffer | null) {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([612, 792]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const lines = [
    "Nomination details",
    "From the horse and owner's profiles and what was typed on Review. Card numbers and tax ids are left blank.",
    `Horse: ${facts.horseName}`,
    `Sire: ${facts.sire}`,
    `Dam: ${facts.dam}`,
    `Foal year: ${facts.foalYear}`,
    `Color: ${facts.color}`,
    `Sex: ${facts.sex}`,
    `Registration: ${facts.registrationNumber}`,
    `Owner: ${facts.ownerName}`,
    `Address: ${facts.ownerAddress}`,
    `Phone: ${facts.ownerPhone}`,
    `Email: ${facts.ownerEmail}`,
  ];
  let y = 740;
  for (const line of lines) {
    page.drawText(line.slice(0, 110), { x: 48, y, size: 11, font, color: rgb(0, 0, 0) });
    y -= 18;
  }
  if (signature && signature.length > 8) {
    try {
      const image = await pdf.embedPng(signature);
      page.drawText("Signed for this form only", { x: 48, y: y - 8, size: 11, font });
      page.drawImage(image, { x: 48, y: y - 80, width: 160, height: 60 });
    } catch {
      page.drawText("The signature drawing could not be placed.", { x: 48, y: y - 8, size: 11, font });
    }
  }
  return pdf;
}

async function signaturePage(signature: Buffer) {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([612, 792]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  page.drawText("Signed for this form only. This drawing is not saved.", { x: 48, y: 740, size: 12, font, color: rgb(0, 0, 0) });
  try {
    const image = await pdf.embedPng(signature);
    page.drawImage(image, { x: 48, y: 660, width: 180, height: 60 });
  } catch {
    page.drawText("The signature drawing could not be placed.", { x: 48, y: 700, size: 12, font });
  }
  return pdf;
}

async function coverPage(cover: CoverSheet) {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([612, 792]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const lines = ["Nomination mail kit", "Review the form, then mail it yourself. Stayblz does not send the payment."];
  if (cover.payeeVerified && cover.payableTo) {
    lines.push(`Make check payable to: ${cover.payableTo}`);
    lines.push(...cover.addressLines.filter(Boolean).map((line) => `Mail to: ${line}`));
  } else lines.push("Payable to and the mailing address are shown after the payee record is verified.");
  if (cover.dueOn) lines.push(`Deadline: ${cover.deadlineLabel || "Payment"} due ${cover.dueOn}`);
  if (cover.amountCents != null) lines.push(`Amount: ${money(cover.amountCents)}`);
  if (cover.certifiedMail) lines.push("This form asks for certified or registered mail.");
  if (cover.email) lines.push(`Email listed on the form: ${cover.email}`);
  if (cover.fax) lines.push(`Fax listed on the form: ${cover.fax}`);
  let y = 740;
  for (const line of lines) {
    page.drawText(line.slice(0, 110), { x: 48, y, size: 12, font, color: rgb(0, 0, 0) });
    y -= 22;
  }
  return pdf;
}

async function append(target: PDFDocument, source: PDFDocument) {
  const pages = await target.copyPages(source, source.getPageIndices());
  for (const page of pages) target.addPage(page);
}

/** A print kit. Any fill failure becomes the original PDF plus a typed details sheet. */
export async function buildKit(input: {
  original: Buffer | null;
  facts: FillFacts;
  template: FormTemplate | null;
  cover: CoverSheet;
  signaturePng: Buffer | null;
}): Promise<{ pdf: Buffer; strategy: FillStrategy }> {
  const names = input.original ? await acroNames(input.original) : [];
  let strategy = chooseStrategy({ template: input.template, acroNames: names, acroFailed: false });
  let formBytes: Buffer | null = null;
  if (input.original && strategy === "acroform" && input.template) {
    try {
      formBytes = await tryAcro(input.original, input.template, input.facts);
    } catch {
      strategy = "sheet";
    }
  } else if (input.original && strategy === "overlay" && input.template) {
    try {
      formBytes = await tryOverlay(input.original, input.template, input.facts);
    } catch {
      strategy = "sheet";
    }
  } else strategy = "sheet";
  if (!formBytes && input.original) {
    try {
      await PDFDocument.load(input.original);
      formBytes = input.original;
    } catch {
      formBytes = null;
    }
  }
  const kit = await PDFDocument.create();
  await append(kit, await coverPage(input.cover));
  if (formBytes) {
    try {
      await append(kit, await PDFDocument.load(formBytes));
    } catch {
      strategy = "sheet";
    }
  }
  if (strategy === "sheet") await append(kit, await detailsPage(input.facts, input.cover, input.signaturePng));
  else if (input.signaturePng) await append(kit, await signaturePage(input.signaturePng));
  return { pdf: Buffer.from(await kit.save()), strategy };
}

export async function listAcroFields(bytes: Buffer) {
  return acroNames(bytes);
}

export function coverFrom(input: {
  payee: { status?: string; payable_to?: string; address_line1?: string; address_line2?: string; city?: string; state?: string; zip?: string; email?: string; phone?: string; certified_recommended?: boolean } | null;
  deadline: { label?: string; due_on?: string; amount_cents?: number | null; verification?: string } | null;
  template: FormTemplate | null;
}): CoverSheet {
  const verified = input.payee?.status === "verified";
  const mail = input.template?.mailMethod;
  const named = input.payee as { name?: string } | null;
  const payable = verified ? input.payee?.payable_to || named?.name || "" : "";
  return {
    payableTo: payable || null,
    addressLines: verified
      ? [input.payee?.address_line1 ?? "", input.payee?.address_line2 ?? "", [input.payee?.city, input.payee?.state, input.payee?.zip].filter(Boolean).join(" ")].filter(Boolean)
      : [],
    payeeVerified: verified,
    deadlineLabel: input.deadline?.verification === "verified" ? String(input.deadline.label ?? "") : null,
    dueOn: input.deadline?.verification === "verified" && input.deadline.due_on ? String(input.deadline.due_on).slice(0, 10) : null,
    amountCents: input.deadline?.verification === "verified" ? (input.deadline.amount_cents ?? null) : null,
    certifiedMail: mail === "certified" || mail === "registered" || (verified && input.payee?.certified_recommended === true),
    email: input.template?.contactEmail || (verified ? input.payee?.email || null : null) || null,
    fax: input.template?.contactFax || null,
  };
}
