import { hasCardNumber } from "./sensitiveText";

/**
 * Horse papers (routes/horsePapers.ts, table owner_horse_papers in 202612110002_horse_papers.sql): a horse's
 * microchip / ID, Coggins test, health certificate, registration papers and other papers, kept on its profile
 * for its owners only. This file holds the rules for what a paper may contain; the route checks who may see it.
 */
export const PAPER_KINDS = ["microchip", "coggins", "health", "registration", "other"] as const;
export type PaperKind = (typeof PAPER_KINDS)[number];

export const MAX_PAPERS_PER_HORSE = 40;
export const MAX_PAPER_BYTES = 10 * 1024 * 1024;

/** Photos of a paper (the browser turns them into JPEG first) or a PDF: the first bytes must match the type. */
export const PAPER_FILE_TYPES: Record<string, { extension: string; looksRight: (b: Buffer) => boolean }> = {
  "image/jpeg": { extension: "jpg", looksRight: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  "image/png": {
    extension: "png",
    looksRight: (b) => b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  },
  "image/webp": {
    extension: "webp",
    looksRight: (b) => b.length > 12 && b.subarray(0, 4).toString("ascii") === "RIFF" && b.subarray(8, 12).toString("ascii") === "WEBP",
  },
  "application/pdf": { extension: "pdf", looksRight: (b) => b.length > 5 && b.subarray(0, 5).toString("ascii") === "%PDF-" },
};

export class PaperInputError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

export interface PaperDetails {
  kind: PaperKind;
  label: string;
  number: string;
  issued_on: string | null;
  expires_on: string | null;
  notes: string;
}

const text = (value: unknown, max: number, what: string) => {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw new PaperInputError(`Check the ${what}.`);
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, (c) => (c === "\n" ? "\n" : " ")).trim();
  if (clean.length > max) throw new PaperInputError(`The ${what} can be up to ${max} characters.`);
  return clean;
};

/** "YYYY-MM-DD" (a real calendar date between 1980 and 2100), or null when left empty. */
function day(value: unknown, what: string): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new PaperInputError(`Check the ${what}.`);
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  if (y < 1980 || y > 2100 || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) throw new PaperInputError(`Check the ${what}.`);
  return value;
}

/** The details of a paper from the browser's JSON (everything but the file). Throws PaperInputError. */
export function paperInput(body: any): PaperDetails {
  if (!body || typeof body !== "object") throw new PaperInputError("Check the form and try again.");
  const kind = body.kind;
  if (!PAPER_KINDS.includes(kind)) throw new PaperInputError("Choose what kind of paper this is.");
  const label = text(body.label, 80, "name").replace(/\s+/g, " ");
  const number = text(body.number, 40, "number").replace(/\s+/g, " ");
  if (number && !/^[\p{L}\p{N} .\-/#:]+$/u.test(number))
    throw new PaperInputError("The number can only have letters, numbers, spaces and - / . # :");
  const notes = text(body.notes, 500, "note");
  const issued_on = day(body.issuedOn, "issue date");
  const expires_on = day(body.expiresOn, "expiry date");
  if (issued_on && expires_on && expires_on < issued_on) throw new PaperInputError("The expiry date is before the issue date.");
  // Owners share these with each other: a card number here is a mistake (docs/security.md → card guard).
  if ([label, number, notes].some(hasCardNumber))
    throw new PaperInputError("That looks like a card number. Don't keep card details here.", "card_number_blocked");
  return { kind, label, number, issued_on, expires_on, notes };
}

/** A safe display name for an uploaded file: no folders, no control characters, at most 120 characters. */
export function fileNameFrom(value: unknown, type: string): string {
  const extension = PAPER_FILE_TYPES[type]?.extension ?? "file";
  let name = typeof value === "string" ? value : "";
  name = name.split(/[\\/]/).pop() ?? "";
  name = name.replace(/[\u0000-\u001f\u007f"<>|*?]/g, "").replace(/\s+/g, " ").trim();
  if (!name || name === "." || name === "..") name = `paper.${extension}`;
  if (name.length > 120) {
    const dot = name.lastIndexOf(".");
    const ext = dot > 0 && name.length - dot <= 8 ? name.slice(dot) : "";
    name = name.slice(0, 120 - ext.length) + ext;
  }
  return name;
}

/** Content-Disposition for a download: a plain ASCII fallback plus the real name (RFC 6266 / 5987). */
export function contentDisposition(kind: "inline" | "attachment", name: string) {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

export const KIND_WORDS: Record<PaperKind, string> = {
  microchip: "a microchip / ID",
  coggins: "a Coggins test",
  health: "a health certificate",
  registration: "registration papers",
  other: "a paper",
};
