import { createHash } from "node:crypto";

/** HTTP code and message for a rejected personal name. The message never names the blocked word. */
export const INVALID_PERSON_NAME = "INVALID_PERSON_NAME";
export const REAL_PERSON_NAME_MESSAGE = "Please enter your real first and last name.";

export type PersonNameReason =
  | "missing"
  | "too_short"
  | "digits"
  | "url_or_email"
  | "symbols"
  | "repeated"
  | "keyboard"
  | "gibberish"
  | "identical"
  | "placeholder"
  | "blocked_token";

export type PersonNameSuccess = {
  ok: true;
  firstName: string;
  lastName: string;
  fullName: string;
};

export type PersonNameFailure = {
  ok: false;
  reason: PersonNameReason;
  length: number;
  nameHash: string;
};

export type PersonNameResult = PersonNameSuccess | PersonNameFailure;

const SUFFIXES = new Set(["jr", "jnr", "sr", "snr", "ii", "iii", "iv"]);

const BLOCKED_PHRASES = new Set([
  "hip check",
  "john doe",
  "jane doe",
  "test user",
  "test account",
  "fake name",
  "no name",
  "not applicable",
  "lorem ipsum",
  "foo bar",
  "mickey mouse",
  "donald duck",
  "santa claus",
  "peter pan",
  "bruce wayne",
  "clark kent",
  "tony stark",
  "homer simpson",
  "bart simpson",
  "darth vader",
  "harry potter",
  "james bond",
  "sherlock holmes",
  "elon musk",
  "donald trump",
  "joe biden",
  "barack obama",
  "taylor swift",
  "ben dover",
  "mike hunt",
  "hugh jass",
  "seymour butts",
  "amanda huggenkiss",
  "first last",
  "your name",
  "full name",
  "real name",
  "new user",
  "demo user",
  "guest user",
  "stayblz ai",
  "stayblz support",
  "stayblz admin",
  "claim game",
]);

const BLOCKED_TOKENS = new Set([
  "test",
  "testing",
  "tester",
  "fake",
  "dummy",
  "sample",
  "example",
  "demo",
  "guest",
  "admin",
  "administrator",
  "moderator",
  "mod",
  "support",
  "staff",
  "official",
  "system",
  "root",
  "null",
  "undefined",
  "unknown",
  "anonymous",
  "anon",
  "nobody",
  "none",
  "n/a",
  "na",
  "bot",
  "spam",
  "scam",
  "scammer",
  "temp",
  "temporary",
  "trial",
  "promo",
  "stayblz",
  "suprah",
  "hip",
  "check",
  "checker",
  "catalog",
  "catalogue",
  "auction",
  "auctions",
  "pedigree",
  "pedigrees",
  "stallion",
  "broodmare",
  "yearling",
  "weanling",
  "foal",
  "horse",
  "horses",
  "thoroughbred",
  "quarterhorse",
  "syndicate",
  "consignor",
  "bloodstock",
  "jockey",
  "trainer",
  "breeder",
  "owner",
  "username",
  "user",
  "account",
  "member",
  "profile",
  "asdf",
  "qwerty",
  "zxcv",
  "foobar",
  "baz",
  "lorem",
  "ipsum",
  "fuck",
  "shit",
  "bitch",
  "asshole",
  "cunt",
  "dick",
  "porn",
  "sex",
  "xxx",
  "casino",
  "crypto",
  "bitcoin",
  "forex",
  "loan",
  "viagra",
]);

const KEYBOARD_MASHES = [
  "qwertyuiop",
  "asdfghjkl",
  "zxcvbnm",
  "qwerty",
  "asdfgh",
  "zxcvbn",
  "qwer",
  "asdf",
  "zxcv",
  "hjkl",
  "wasd",
  "poiuyt",
  "lkjhg",
  "mnbvc",
];

const ALLOWED_NAME = /^[\p{L}\s'.\u2019\u2010\u2011-]+$/u;
const URL_OR_EMAIL = /https?:|www\.|@|\.(?:com|net|org|io|co|app|dev|info|biz)\b/i;
const REPEATED_LETTER = /(\p{L})\1{3,}/iu;
const VOWEL = /[aeiouyàáâãäåāăąèéêëēĕėęěìíîïĩīĭįıòóôõöøōŏőùúûüũūŭůűųýÿŷæœ]/i;

const collapse = (value: string) => value.normalize("NFC").replace(/\s+/g, " ").trim();

const lettersOf = (value: string) => [...value].filter((ch) => /\p{L}/u.test(ch)).join("");

const fold = (value: string) =>
  value
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase();

/** Case-insensitive, punctuation-stripped key used for phrase and token checks. */
export function personNameKey(value: string): string {
  return fold(value)
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

const nameHash = (value: string) => createHash("sha256").update(personNameKey(value) || value).digest("hex").slice(0, 16);

const fail = (reason: PersonNameReason, raw: string): PersonNameFailure => ({
  ok: false,
  reason,
  length: raw.length,
  nameHash: nameHash(raw),
});

const isSuffix = (token: string) => SUFFIXES.has(personNameKey(token));

const isInitial = (token: string) => {
  const letters = lettersOf(token);
  return letters.length === 1;
};

const isKeyboardMash = (token: string) => {
  const key = fold(lettersOf(token));
  if (key.length < 4) return false;
  return KEYBOARD_MASHES.some((mash) => key === mash || mash.startsWith(key) || key.startsWith(mash));
};

const isGibberish = (token: string) => {
  const letters = lettersOf(token);
  return letters.length >= 5 && !VOWEL.test(letters);
};

function splitName(firstName: string, lastName: string): { firstName: string; lastName: string; tokens: string[] } {
  const first = collapse(firstName);
  const last = collapse(lastName);
  const tokens = `${first} ${last}`.trim().split(" ").filter(Boolean);
  return { firstName: first, lastName: last, tokens };
}

function fromFullName(fullName: string): { firstName: string; lastName: string } | null {
  const tokens = collapse(fullName).split(" ").filter(Boolean);
  const kept = tokens.filter((token, index) => !(index === tokens.length - 1 && isSuffix(token)));
  if (kept.length < 2) return null;
  return { firstName: kept[0]!, lastName: kept.slice(1).join(" ") };
}

/**
 * Checks a personal first + last name (or a full name) for a real person.
 * Organisation, stable, and farm names are out of scope.
 */
export function validateRealPersonName(firstName: unknown, lastName?: unknown): PersonNameResult {
  let first = typeof firstName === "string" ? firstName : "";
  let last = typeof lastName === "string" ? lastName : "";
  if (lastName === undefined && typeof firstName === "string") {
    const split = fromFullName(firstName);
    if (!split) return fail(collapse(firstName) ? "too_short" : "missing", typeof firstName === "string" ? firstName : "");
    first = split.firstName;
    last = split.lastName;
  }
  if (typeof firstName !== "string" || (lastName !== undefined && typeof lastName !== "string")) {
    return fail("missing", `${String(firstName ?? "")} ${String(lastName ?? "")}`.trim());
  }

  const raw = `${first} ${last}`.trim();
  if (!collapse(first) || !collapse(last)) return fail("missing", raw);

  const combined = collapse(`${first} ${last}`);
  if (/\d/.test(combined)) return fail("digits", combined);
  if (URL_OR_EMAIL.test(combined)) return fail("url_or_email", combined);
  if (!ALLOWED_NAME.test(collapse(first)) || !ALLOWED_NAME.test(collapse(last))) return fail("symbols", combined);
  if (REPEATED_LETTER.test(combined)) return fail("repeated", combined);

  const parts = splitName(first, last);
  const significant = parts.tokens.filter((token, index) => !(index === parts.tokens.length - 1 && isSuffix(token)));
  if (significant.length < 2) return fail("too_short", combined);

  const letterTokens = significant.map(lettersOf);
  const realTokens = significant.filter((token) => lettersOf(token).length >= 2 || isInitial(token));
  if (realTokens.length < 2) return fail("too_short", combined);
  if (!letterTokens.some((letters) => letters.length >= 2)) return fail("too_short", combined);
  if (significant.some((token) => !isInitial(token) && lettersOf(token).length < 2)) return fail("too_short", combined);

  if (significant.some((token) => isKeyboardMash(token))) return fail("keyboard", combined);
  if (significant.some((token) => isGibberish(token))) return fail("gibberish", combined);

  const firstKey = personNameKey(parts.firstName);
  const lastKey = personNameKey(parts.lastName);
  const firstToken = personNameKey(significant[0]!);
  const lastToken = personNameKey(significant[significant.length - 1]!);
  if ((firstKey && firstKey === lastKey) || (firstToken && firstToken === lastToken)) return fail("identical", combined);

  const phrase = personNameKey(combined);
  if (BLOCKED_PHRASES.has(phrase)) return fail("placeholder", combined);

  const blocked = significant.some((token) => {
    const key = personNameKey(token);
    return BLOCKED_TOKENS.has(key) || BLOCKED_TOKENS.has(fold(token));
  });
  if (blocked || BLOCKED_TOKENS.has(firstKey) || BLOCKED_TOKENS.has(lastKey)) return fail("blocked_token", combined);

  return {
    ok: true,
    firstName: parts.firstName,
    lastName: parts.lastName,
    fullName: `${parts.firstName} ${parts.lastName}`,
  };
}

/** True when both personal name fields look like a real first and last name. */
export function isRealPersonName(firstName: unknown, lastName?: unknown): boolean {
  return validateRealPersonName(firstName, lastName).ok;
}

export function invalidPersonNameBody() {
  return { code: INVALID_PERSON_NAME, error: REAL_PERSON_NAME_MESSAGE };
}

/** Lightweight warning: hash, length, and reason only. Never logs the name or other secrets. */
export function logRejectedPersonName(result: PersonNameFailure, context: string) {
  console.warn("[auth] rejected person name", {
    context,
    reason: result.reason,
    length: result.length,
    nameHash: result.nameHash,
  });
}

/** When both name fields are present, reject a fake or placeholder personal name. */
export function rejectInvalidPersonName(
  firstName: unknown,
  lastName: unknown,
  context: string,
): PersonNameFailure | null {
  if (typeof firstName !== "string" || typeof lastName !== "string") return null;
  if (!firstName.trim() || !lastName.trim()) return null;
  const result = validateRealPersonName(firstName, lastName);
  if (result.ok) return null;
  logRejectedPersonName(result, context);
  return result;
}
