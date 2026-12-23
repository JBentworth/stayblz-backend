/**
 * Listing and Feed drafts stay grounded in the facts given to Stayblz AI.
 * A name-only model reply is replaced with a short multi-sentence draft.
 * The whole listing request is capped so a hung lookup cannot sit open.
 */

export const LISTING_WRITER_TIMEOUT_MS = 25_000;
export const LISTING_WEB_BUDGET_MS = 8_000;

export type ListingDraftFormat = "sale_listing" | "syndicate_update" | "share_post";

export type ListingDraftFacts = {
  format: ListingDraftFormat;
  name: string;
  breed?: string | null;
  sex?: string | null;
  color?: string | null;
  foaledYear?: number | null;
  sire?: string | null;
  dam?: string | null;
  damSire?: string | null;
  location?: string | null;
  price?: string | null;
  trainer?: string | null;
  status?: string | null;
  description?: string | null;
  careerRecord?: string | null;
  careerEarnings?: string | null;
  latestRace?: string | null;
};

type Row = Record<string, unknown>;

function text(value: unknown, max: number) {
  if (typeof value === "number" && Number.isFinite(value)) value = String(value);
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/\s+/g, " ").trim();
  if (!trimmed) return null;
  return trimmed.slice(0, max);
}

export function listingWriterTimeoutMs() {
  const raw = Number(process.env.LISTING_WRITER_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw >= 50 && raw <= 60_000) return raw;
  return LISTING_WRITER_TIMEOUT_MS;
}

export function listingWebBudgetMs(remainingMs: number) {
  const raw = Number(process.env.LISTING_WRITER_WEB_TIMEOUT_MS);
  const budget = Number.isFinite(raw) && raw >= 50 && raw <= 25_000 ? raw : LISTING_WEB_BUDGET_MS;
  return Math.max(50, Math.min(budget, Math.max(50, remainingMs)));
}

export async function withDeadline<T>(work: Promise<T>, ms: number, label = "listing_timeout"): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(label);
      (error as Error & { code?: string }).code = label;
      reject(error);
    }, Math.max(1, ms));
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function remainingMs(deadline: number) {
  return Math.max(0, deadline - Date.now());
}

export function listingPriceText(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return `$${Math.round(value).toLocaleString("en-US")}`;
  }
  const raw = text(value, 40);
  if (!raw) return null;
  const digits = raw.replace(/[^\d.]/g, "");
  const amount = Number(digits);
  if (!Number.isFinite(amount) || amount <= 0) return raw.startsWith("$") ? raw : null;
  return `$${Math.round(amount).toLocaleString("en-US")}`;
}

function fold(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function sentences(value: string) {
  return value
    .split(/(?<=[.!?])\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function nameOnly(body: string, names: Array<string | null | undefined>) {
  const folded = fold(body);
  if (!folded) return true;
  for (const name of names) {
    const want = fold(String(name ?? ""));
    if (want && folded === want) return true;
  }
  return false;
}

/** A Marketplace or Feed draft must be more than the horse name. */
export function thinListingDraft(body: string, names: Array<string | null | undefined>) {
  const trimmed = body.trim();
  if (!trimmed) return true;
  if (nameOnly(trimmed, names)) return true;
  if (trimmed.length < 80) return true;
  if (sentences(trimmed).length < 2 && trimmed.length < 160) return true;
  return false;
}

function firstText(...values: unknown[]) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
    if (Array.isArray(value)) {
      const joined = value.map((item) => (typeof item === "string" ? item.trim() : "")).filter(Boolean).join(" ");
      if (joined) return joined;
    }
  }
  return "";
}

export function parseListingModelDraft(json: Row, fallbackTitle: string) {
  const title = firstText(json.title, json.headline, json.name, fallbackTitle).slice(0, 200);
  const body = firstText(json.body, json.description, json.summary, json.text, json.draft, json.listing).slice(0, 2000);
  return { title, body };
}

function article(word: string) {
  return /^[aeiou]/i.test(word) ? "an" : "a";
}

function horseKind(facts: ListingDraftFacts) {
  const bits = [facts.color, facts.breed, facts.sex].map((value) => text(value, 60)).filter((value): value is string => !!value);
  if (!bits.length) return "horse";
  return bits.join(" ");
}

function pedigreeLine(facts: ListingDraftFacts) {
  const sire = text(facts.sire, 80);
  const dam = text(facts.dam, 80);
  if (sire && dam) return `${facts.name} is by ${sire} out of ${dam}.`;
  if (sire) return `${facts.name} is by ${sire}.`;
  if (dam) return `${facts.name} is out of ${dam}.`;
  return null;
}

function latestRaceLine(facts: ListingDraftFacts) {
  return text(facts.latestRace, 200);
}

/** Grounded Marketplace copy. Missing facts stay out. */
export function fallbackListingDraft(facts: ListingDraftFacts) {
  const name = text(facts.name, 80) || "This horse";
  const kind = horseKind({ ...facts, name });
  const price = listingPriceText(facts.price);
  const location = text(facts.location, 80);
  const sentencesOut: string[] = [];

  if (facts.format === "sale_listing") {
    sentencesOut.push(`${name} is ${article(kind)} ${kind} offered on Stayblz Marketplace.`);
    if (price && location) sentencesOut.push(`The asking price is ${price}, and the horse is located in ${location}.`);
    else if (price) sentencesOut.push(`The asking price is ${price}.`);
    else if (location) sentencesOut.push(`${name} is located in ${location}.`);
    const pedigree = pedigreeLine({ ...facts, name });
    if (pedigree) sentencesOut.push(pedigree);
    const record = text(facts.careerRecord, 120);
    const earnings = text(facts.careerEarnings, 40);
    if (record && earnings) sentencesOut.push(`The career record on file is ${record}, with earnings of ${earnings}.`);
    else if (record) sentencesOut.push(`The career record on file is ${record}.`);
    const race = latestRaceLine(facts);
    if (race && sentencesOut.length < 4) sentencesOut.push(`The latest stored start is ${race}.`);
    if (sentencesOut.length < 3) {
      sentencesOut.push("This draft uses only the facts entered or already on file, and it does not add a race record, pedigree, or vet result that was not provided.");
    }
    if (sentencesOut.length < 2) {
      sentencesOut.push("Review the listing details before publishing.");
    }
  } else {
    sentencesOut.push(`${name} is ${article(kind)} ${kind} on Stayblz.`);
    const location = text(facts.location, 80);
    const trainer = text(facts.trainer, 80);
    const status = text(facts.status, 40);
    if (trainer && location) sentencesOut.push(`${name} is with ${trainer} in ${location}.`);
    else if (trainer) sentencesOut.push(`${name} is with trainer ${trainer}.`);
    else if (location) sentencesOut.push(`${name} is located in ${location}.`);
    else if (status) sentencesOut.push(`The status on file is ${status}.`);
    const pedigree = pedigreeLine({ ...facts, name });
    if (pedigree && sentencesOut.length < 3) sentencesOut.push(pedigree);
    const race = latestRaceLine(facts);
    if (race && sentencesOut.length < 3) sentencesOut.push(`The latest stored start is ${race}.`);
    if (sentencesOut.length < 2) {
      sentencesOut.push("This Feed update uses only the horse facts already on file.");
    }
    if (sentencesOut.length < 3) {
      sentencesOut.push("Race results and other details that were not on file were left out.");
    }
  }

  return sentencesOut.slice(0, facts.format === "sale_listing" ? 4 : 3).join(" ");
}

export function listingDraftPrompt(format: ListingDraftFormat) {
  const kind =
    format === "sale_listing"
      ? "Marketplace listing description of 2 to 4 sentences"
      : format === "syndicate_update"
        ? "Feed update of 2 to 3 sentences"
        : "share post of 2 to 3 sentences";
  return [
    `Write a ${kind}.`,
    "The body must be complete sentences a buyer or follower can read.",
    "Never return only the horse name, a title, or a highlight chip as the body.",
    "Keep body within 2000 characters.",
    "Facts labeled onFile are stored in Stayblz.",
    "Facts labeled enteredByMember were typed for this draft and are not a registry check.",
    "When enteredByMember includes a horse name, sire, dam, breed, price, or location, use those typed values for this draft even if onFile is present.",
    "Facts labeled publicFacts were read from Stayblz public tables or a public page found by search, and each one names its source.",
    "Use a publicFacts value only when it is listed.",
    "JSON: { title: string, body: string, highlights: string[], notChecked: string[] }.",
    "Do not invent a price, a buyer, a result, earnings, or a pedigree.",
    "If a price, result, pedigree, or earnings figure is not in the given facts, leave it out and name it in notChecked.",
  ].join(" ");
}

export function latestRaceText(records: Array<{ raceDate?: unknown; track?: unknown; raceName?: unknown; finish?: unknown }>) {
  const row = records[0];
  if (!row) return null;
  const parts = [text(row.raceDate, 10), text(row.track, 80), text(row.raceName, 120), row.finish != null && row.finish !== "" ? `finish ${row.finish}` : null].filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}
