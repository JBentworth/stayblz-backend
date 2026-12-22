import { createHmac, timingSafeEqual } from "node:crypto";
import { PDFDocument, StandardFonts } from "pdf-lib";

/** Stayblz's fee, on top of the nomination and on top of PostGrid's price. */
export const MAILING_FEE_CENTS = 900;
/** The cheque itself. Each letter page beyond the cheque is EXTRA_PAGE_CENTS. */
export const CHEQUE_CENTS = 118;
export const EXTRA_PAGE_CENTS = 21;

export const MAIL_STATUSES = [
  "pending_payment",
  "paid",
  "mailing",
  "mailed",
  "in_transit",
  "delivered",
  "returned",
  "failed",
  "refunded",
] as const;

export type MailStatus = (typeof MAIL_STATUSES)[number];

const RANK: Record<MailStatus, number> = {
  pending_payment: 0,
  paid: 1,
  mailing: 2,
  mailed: 3,
  in_transit: 4,
  delivered: 5,
  returned: 6,
  failed: 6,
  refunded: 6,
};

export type PayeeAddress = {
  status?: string | null;
  payable_to?: string | null;
  name?: string | null;
  address_line1?: string | null;
  address_line2?: string | null;
  city?: string | null;
  state?: string | null;
  zip?: string | null;
};

/** Pages in the letter: the cover, then each page of the official form. */
export async function extraLetterPages(formPdf: Buffer | null): Promise<number> {
  let formPages = 0;
  if (formPdf && formPdf.length) {
    try {
      const doc = await PDFDocument.load(formPdf);
      formPages = doc.getPageCount();
    } catch {
      formPages = 0;
    }
  }
  return 1 + Math.max(0, formPages);
}

/** Cheque at $1.18, plus $0.21 for every letter page. */
export function mailingCostCents(extraPages: number) {
  const extra = Number.isInteger(extraPages) && extraPages > 0 ? extraPages : 0;
  return CHEQUE_CENTS + EXTRA_PAGE_CENTS * extra;
}

export function mailTotals(nominationCents: number, extraPages = 1) {
  if (!Number.isInteger(nominationCents) || nominationCents < 50 || nominationCents > 2_000_000_00) {
    return null;
  }
  const mailingCents = mailingCostCents(extraPages);
  return {
    nominationCents,
    mailingCents,
    feeCents: MAILING_FEE_CENTS,
    totalCents: nominationCents + mailingCents + MAILING_FEE_CENTS,
    providerCostCents: mailingCents,
  };
}

/** Dollars for the quote. The fee is 9, not 900. Postage is separate. */
export function quoteAmounts(nominationCents: number | null, extraPages = 1) {
  const mailingCost = mailingCostCents(extraPages) / 100;
  const totals = nominationCents == null ? null : mailTotals(nominationCents, extraPages);
  if (!totals) return { nominationAmount: null as number | null, mailingCost, fee: 9, total: null as number | null };
  return {
    nominationAmount: totals.nominationCents / 100,
    mailingCost,
    fee: 9,
    total: totals.totalCents / 100,
  };
}

function text(value: string | null | undefined) {
  return (value ?? "").trim();
}

/**
 * Mail is available only when a verified payee has a payable name and a full mailing address,
 * and the nomination amount is a real charge. Missing pieces are not filled in.
 */
export function mailAvailability(input: { payee: PayeeAddress | null; amountCents: number | null }):
  | { available: true; payee: string; line1: string; line2: string; city: string; state: string; zip: string; address: string }
  | { available: false; reason: string } {
  const payee = input.payee;
  const name = text(payee?.payable_to) || text(payee?.name);
  if (!payee || payee.status !== "verified" || !name) {
    return { available: false, reason: "This race has no official payee on file." };
  }
  const line1 = text(payee.address_line1);
  const city = text(payee.city);
  const state = text(payee.state);
  const zip = text(payee.zip);
  if (!line1 || !city || !state || !zip) {
    return { available: false, reason: "This race has no mailing address on file." };
  }
  if (!mailTotals(input.amountCents ?? -1)) {
    return { available: false, reason: "The nomination amount isn't set." };
  }
  const line2 = text(payee.address_line2);
  const address = [line1, line2, `${city}, ${state} ${zip}`].filter(Boolean).join(", ");
  return { available: true, payee: name, line1, line2, city, state, zip, address };
}

/** One cheque per mailing row. A retry of that row sends the same key. */
export function chequeIdempotencyKey(mailingId: string) {
  return `nomination-mail:${mailingId}`;
}

export function memoLine(horseName: string, raceName: string) {
  return `${horseName} ${raceName}`.replace(/\s+/g, " ").trim().slice(0, 40);
}

/** A real acknowledgement from the last two hours. Missing or stale is not accepted. */
export function finalAcknowledgement(value: unknown, now = Date.now()): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return null;
  if (time > now + 2 * 60 * 1000) return null;
  if (now - time > 2 * 60 * 60 * 1000) return null;
  return new Date(time).toISOString();
}

export function estimateDelivery(from = new Date()) {
  const day = new Date(from.getTime());
  day.setUTCDate(day.getUTCDate() + 6);
  return day.toISOString().slice(0, 10);
}

const FORWARD: MailStatus[] = ["pending_payment", "paid", "mailing", "mailed", "in_transit", "delivered"];

/** A later PostGrid event can move the mailing forward. It does not walk a delivered cheque backwards. */
export function nextMailStatus(current: MailStatus, incoming: MailStatus): MailStatus {
  if (current === "refunded" || current === "failed" || current === "returned" || current === "delivered") return current;
  if (incoming === "returned" || incoming === "failed") return incoming;
  if (RANK[incoming] > RANK[current] && FORWARD.includes(incoming)) return incoming;
  return current;
}

export function statusFromPostgrid(input: { status?: string | null; imbStatus?: string | null }): MailStatus | null {
  const imb = (input.imbStatus ?? "").toLowerCase();
  if (imb === "returned_to_sender") return "returned";
  if (imb === "out_for_delivery" || imb === "entered_mail_stream") return "in_transit";
  const status = (input.status ?? "").toLowerCase();
  if (status === "completed") return "delivered";
  if (status === "processed_for_delivery") return "mailed";
  if (status === "printing" || status === "ready") return "mailing";
  if (status === "cancelled" || status === "canceled") return "failed";
  return null;
}

export function verifyPostgridSignature(raw: Buffer, header: string | undefined, secret: string, now = Date.now()) {
  const key = secret.trim();
  if (!key || !header) return false;
  let stamp = "";
  let given = "";
  for (const part of header.split(",")) {
    const at = part.indexOf("=");
    if (at < 1) continue;
    const name = part.slice(0, at).trim();
    const value = part.slice(at + 1).trim();
    if (name === "t") stamp = value;
    if (name === "v1") given = value;
  }
  if (!/^\d+$/.test(stamp) || !/^[0-9a-f]+$/i.test(given)) return false;
  const millis = stamp.length >= 13 ? Number(stamp) : Number(stamp) * 1000;
  if (!Number.isFinite(millis) || Math.abs(now - millis) > 5 * 60 * 1000) return false;
  const expected = createHmac("sha256", key).update(`${stamp}.${raw.toString("utf8")}`).digest("hex");
  const left = Buffer.from(expected, "hex");
  const right = Buffer.from(given, "hex");
  if (left.length !== right.length || left.length === 0) return false;
  return timingSafeEqual(left, right);
}

export function timelineFor(status: MailStatus, at: { paid?: string | null; mailed?: string | null; transit?: string | null; delivered?: string | null; refunded?: string | null }) {
  const steps: { label: string; at: string | null }[] = [];
  const reached = RANK[status];
  if (reached >= RANK.paid || status === "refunded") steps.push({ label: "Paid", at: at.paid ?? null });
  if (reached >= RANK.mailed && status !== "refunded" && status !== "failed") steps.push({ label: "Mailed", at: at.mailed ?? null });
  if (reached >= RANK.in_transit && status !== "refunded" && status !== "failed") steps.push({ label: "In transit", at: at.transit ?? at.mailed ?? null });
  if (status === "delivered") steps.push({ label: "Delivered", at: at.delivered ?? null });
  if (status === "returned") steps.push({ label: "Returned", at: null });
  if (status === "refunded") steps.push({ label: "Refunded", at: at.refunded ?? null });
  if (status === "failed") steps.push({ label: "Couldn't be mailed", at: null });
  return steps;
}

function line(value: string) {
  return value.replace(/[^\x20-\x7e]/g, " ").replace(/\s+/g, " ").trim().slice(0, 90);
}

/** Cover page, then the official form when we have its PDF. */
export async function letterPdf(input: { horse: string; race: string; owner: string; amount: string; payee: string; formPdf: Buffer | null }) {
  // No creation date inside the file, so a check tried again sends exactly the same letter.
  const doc = await PDFDocument.create({ updateMetadata: false });
  const page = doc.addPage();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const rows = [
    "Nomination",
    `Horse: ${line(input.horse)}`,
    `Race: ${line(input.race)}`,
    `Owner: ${line(input.owner)}`,
    `Amount: ${line(input.amount)}`,
    `Payable to: ${line(input.payee)}`,
  ];
  rows.forEach((row, index) => page.drawText(row, { x: 48, y: 720 - index * 24, size: 12, font }));
  if (input.formPdf) {
    try {
      const form = await PDFDocument.load(input.formPdf);
      const pages = await doc.copyPages(form, form.getPageIndices());
      pages.forEach((copied) => doc.addPage(copied));
    } catch {
      /* The cover still goes out. A form that is not a PDF is not invented. */
    }
  }
  return Buffer.from(await doc.save());
}
