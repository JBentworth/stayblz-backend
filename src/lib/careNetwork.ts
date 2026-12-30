import { createHash, randomBytes } from "node:crypto";
import { hasCardNumber } from "./sensitiveText";

/** Quarter Horse and Thoroughbred only. Anything else is not a care-network breed. */
export function breedCode(value: unknown): "thoroughbred" | "quarter_horse" | null {
  if (typeof value !== "string") return null;
  const v = value.trim().toLowerCase().replace(/[_-]+/g, " ");
  if (["tb", "thoroughbred", "thoroughbreds"].includes(v)) return "thoroughbred";
  if (["qh", "quarter horse", "quarterhorse", "american quarter horse", "aqha"].includes(v)) return "quarter_horse";
  return null;
}

export const breedLabel = (code: "thoroughbred" | "quarter_horse") => (code === "quarter_horse" ? "Quarter Horse" : "Thoroughbred");

export const OWNERSHIP_DISCLAIMER =
  "Stayblz does not establish legal ownership. Ownership is recorded by The Jockey Club (Thoroughbreds) and AQHA (Quarter Horses).";

export const HOLD_MS = 72 * 60 * 60 * 1000;
export const MATCH_THRESHOLD = 1;
export const BREED_MATCH_THRESHOLD = 0.95;

export type RegistryCode = "JC" | "AQHA";
export type RegistryEvent = "registration" | "transfer" | "ownership_confirmation";

export const registryForBreed = (breed: "thoroughbred" | "quarter_horse"): RegistryCode => (breed === "thoroughbred" ? "JC" : "AQHA");

export function normalizeRegistry(value: unknown): RegistryCode | null {
  if (typeof value !== "string") return null;
  const v = value.trim().toLowerCase().replace(/[_-]+/g, " ");
  if (["jc", "jockey club", "the jockey club"].includes(v)) return "JC";
  if (v === "aqha") return "AQHA";
  return null;
}

export function normalizePersonName(value: string) {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeRegistration(value: string) {
  return value.trim().toUpperCase().replace(/[\s-]+/g, "");
}

/** AQHA numbers are digits, sometimes one trailing letter. Jockey Club numbers are up to two letters then digits. */
export function registrationFits(registry: RegistryCode, number: string) {
  const n = normalizeRegistration(number);
  if (!n) return false;
  if (registry === "AQHA") return /^[0-9]{4,8}[A-Z]?$/.test(n);
  return /^[A-Z]{0,2}[0-9]{5,10}$/.test(n);
}

function levenshtein(a: string, b: string) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = i - 1;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const next = a[i - 1] === b[j - 1] ? prev : Math.min(prev, row[j - 1], row[j]) + 1;
      prev = row[j];
      row[j] = next;
    }
  }
  return row[b.length];
}

/** 1 when the names are the same after folding case and punctuation. */
export function similarity(a: string, b: string) {
  const left = normalizePersonName(a);
  const right = normalizePersonName(b);
  if (!left || !right) return 0;
  if (left === right) return 1;
  return 1 - levenshtein(left, right) / Math.max(left.length, right.length);
}

export function breedFlags(breed: string | null | undefined, source: string | null | undefined) {
  const entered = (breed ?? "").trim();
  const breedConfirmed = source === "registry_confirmed";
  return { breedConfirmed, breedConfirmationNeeded: !breedConfirmed && entered.length > 0 };
}

/** A filing can document a horse only when the registry matches the breed. */
export function registryMatchesBreed(breed: "thoroughbred" | "quarter_horse", registry: RegistryCode) {
  return registryForBreed(breed) === registry;
}

export function accessGrantError(status: string, access: string, frozen: boolean): { error: string; code: string } | null {
  if (frozen && access !== "view")
    return { error: "This horse is frozen while an ownership transfer is disputed.", code: "ownership_frozen" };
  if (access === "view") {
    if (status === "claim_pending" || status === "registry_documented") return null;
    return { error: "View access needs a pending claim. Edit access needs a Jockey Club or AQHA filing.", code: "not_documented" };
  }
  if (status !== "registry_documented")
    return { error: "Only a Jockey Club or AQHA filing can grant edit access.", code: "registry_required" };
  return null;
}

const norm = (value: string) => value.trim().toLowerCase().replace(/\s+/g, " ");

/** Same horse, same breed. A Thoroughbred never matches a Quarter Horse. */
export function claimMatchKey(input: { name: string; foaledYear: number | null; breed: "thoroughbred" | "quarter_horse"; registry: string; registrationNumber: string }) {
  if (input.registrationNumber) return `reg:${input.breed}:${norm(input.registry)}:${norm(input.registrationNumber)}`.slice(0, 200);
  return `name:${input.breed}:${norm(input.name)}:${input.foaledYear ?? ""}`.slice(0, 200);
}

export class CareInputError extends Error {}

const line = (value: unknown, max: number, label: string) => {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string") throw new CareInputError(`Check the ${label}.`);
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (clean.length > max) throw new CareInputError(`The ${label} can be up to ${max} characters.`);
  if (hasCardNumber(clean)) throw new CareInputError("That looks like a card number. Don't put card details here.");
  return clean;
};

export function day(value: unknown, label: string, required = false): string | null {
  if (value === undefined || value === null || value === "") {
    if (required) throw new CareInputError(`Enter the ${label}.`);
    return null;
  }
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new CareInputError(`Check the ${label}.`);
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  if (y < 1980 || y > 2100 || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) throw new CareInputError(`Check the ${label}.`);
  return value;
}

export const PROVIDER_TYPES = ["trainer", "vet", "farrier"] as const;
export const ACCESS_LEVELS = ["view", "edit_records", "edit_records_and_bill"] as const;
export const RECORD_KINDS = ["exam", "procedure", "xray", "vaccine", "coggins", "health", "shoeing", "registration", "bill_of_sale", "other"] as const;

export function sendInput(body: Record<string, unknown>) {
  const providerType = body.providerType ?? body.provider_type;
  if (typeof providerType !== "string" || !(PROVIDER_TYPES as readonly string[]).includes(providerType))
    throw new CareInputError("Choose a trainer, vet or farrier.");
  const access = body.access ?? body.accessLevel ?? "view";
  if (typeof access !== "string" || !(ACCESS_LEVELS as readonly string[]).includes(access))
    throw new CareInputError("Choose what they can do.");
  const payer = body.defaultPayer ?? body.default_payer ?? "owner";
  if (payer !== "owner" && payer !== "trainer") throw new CareInputError("Choose who pays later: the owner or the trainer.");
  const papers = body.paperIds ?? body.papers ?? [];
  if (!Array.isArray(papers) || papers.length > 40 || papers.some((id) => typeof id !== "string"))
    throw new CareInputError("Choose which papers to share.");
  const records = body.recordIds ?? body.records ?? [];
  if (!Array.isArray(records) || records.length > 200 || records.some((id) => typeof id !== "string"))
    throw new CareInputError("Choose which records to share.");
  const email = line(body.email, 254, "email").toLowerCase();
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new CareInputError("Check the email address.");
  const phone = line(body.phone, 40, "phone").replace(/[^\d+().\-\s]/g, "");
  const providerId = body.providerId ?? body.providerUserId ?? null;
  if (providerId !== null && typeof providerId !== "string") throw new CareInputError("Choose the person.");
  if (!providerId && !email && !phone) throw new CareInputError("Choose a person, or enter an email or phone number.");
  return {
    providerType: providerType as (typeof PROVIDER_TYPES)[number],
    access: access as (typeof ACCESS_LEVELS)[number],
    defaultPayer: payer as "owner" | "trainer",
    paperIds: [...new Set(papers)] as string[],
    recordIds: [...new Set(records)] as string[],
    email,
    phone,
    providerId: typeof providerId === "string" ? providerId : null,
  };
}

export function recordInput(body: Record<string, unknown>) {
  const kind = body.kind;
  if (typeof kind !== "string" || !(RECORD_KINDS as readonly string[]).includes(kind))
    throw new CareInputError("Choose the kind of record.");
  const notes = line(body.notes, 4000, "notes");
  const recordOn = day(body.recordOn ?? body.date, "date", true)!;
  const expiresOn = day(body.expiresOn, "expiry");
  const nextDue = day(body.nextDue, "next due");
  if (kind === "shoeing" && !line(body.shoeType, 80, "shoe type") && !notes)
    throw new CareInputError("Enter the shoe type or a note.");
  return {
    kind: kind as (typeof RECORD_KINDS)[number],
    record_on: recordOn,
    notes,
    expires_on: expiresOn,
    shoe_type: line(body.shoeType, 80, "shoe type"),
    front: line(body.front, 80, "front"),
    hind: line(body.hind, 80, "hind"),
    next_due: nextDue,
  };
}

export function newToken() {
  const token = randomBytes(32).toString("hex");
  return { token, hash: createHash("sha256").update(token).digest("hex") };
}

export function tokenHash(token: string) {
  return createHash("sha256").update(token).digest("hex");
}
