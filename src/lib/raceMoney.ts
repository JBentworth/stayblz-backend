/**
 * Purse and claiming price, taken only from values an upstream source actually published.
 *
 * FormFav's runner `claim` is an apprentice weight allowance in kilograms, not a claiming price.
 * A maiden special weight, allowance, or stakes race has no claiming price. A missing purse is null,
 * never zero.
 */

export interface PurseValue {
  amount: number | null;
  /** ISO 4217 when the source stated a currency, or the venue currency FormFav documents for a known country. */
  currency: string | null;
}

export interface ClaimingValue {
  /** The one price every tagged runner shares. Null when they differ or none was published. */
  price: number | null;
  min: number | null;
  max: number | null;
}

export interface RaceMoneyFields {
  purse: number | null;
  purseCurrency: string | null;
  purseFormatted: string | null;
  claimingPrice: number | null;
  claimingPriceMin: number | null;
  claimingPriceMax: number | null;
}

const MAX_MONEY = 2_000_000_000;
/** FormFav documents prizeMoney as the venue's local currency and does not send a currency code. */
const VENUE_CURRENCY: Record<string, string> = {
  us: "USD",
  ca: "CAD",
  gb: "GBP",
  uk: "GBP",
  ie: "EUR",
  fr: "EUR",
  au: "AUD",
  nz: "NZD",
  hk: "HKD",
  jp: "JPY",
  sg: "SGD",
};
const SYMBOL: Record<string, string> = {
  USD: "$",
  CAD: "CA$",
  GBP: "£",
  EUR: "€",
  AUD: "A$",
  NZD: "NZ$",
  HKD: "HK$",
  JPY: "¥",
  SGD: "S$",
};
const CLAIMING_TYPES = new Set(["claiming", "maiden_claiming", "optional_claiming"]);
const CLAIM_WORD = /\b(?:clm|mcl|ocl|claiming|claimer|optional\s+claim(?:ing)?|selling|seller)\b/i;
const AMOUNT = String.raw`\$?\s*(\d{1,3}(?:,\d{3})+|\d{4,7})`;
const RANGE_RE = new RegExp(String.raw`${AMOUNT}\s*(?:-|–|—|\bto\b)\s*${AMOUNT}`, "gi");
const TAGGED_RE = new RegExp(
  String.raw`\b(?:clm|mcl|ocl|claiming|claimer|selling|seller)\b[^0-9$]{0,24}${AMOUNT}`,
  "gi",
);

export function isMissingRaceMoneySchema(error: unknown) {
  const row = error as { code?: string; message?: string } | null;
  const code = row?.code ?? "";
  const message = row?.message ?? "";
  return (
    code === "42703" ||
    code === "42883" ||
    code === "PGRST202" ||
    code === "PGRST204" ||
    /does not exist|schema cache|could not find the function|could not find the table/i.test(message)
  );
}

/** A published positive amount. Zero, blank, and anything that is not a number are null. */
export function moneyAmount(raw: unknown): number | null {
  if (raw == null || raw === "") return null;
  const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() ? Number(raw.replace(/,/g, "")) : NaN;
  if (!Number.isFinite(n) || n <= 0) return null;
  const whole = Math.round(n);
  if (Math.abs(n - whole) > 0.001) return null;
  if (whole > MAX_MONEY) return null;
  return whole;
}

export function currencyCode(raw: unknown): string | null {
  return typeof raw === "string" && /^[A-Z]{3}$/.test(raw) ? raw : null;
}

/** FormFav prizeMoney ("27000", "£5,000") plus the meeting country when the amount has no currency mark. */
export function purseFromFormFav(prizeMoney: unknown, country?: string | null): PurseValue {
  if (prizeMoney == null || prizeMoney === "") return { amount: null, currency: null };
  const text = String(prizeMoney).trim();
  if (!text || text.toLowerCase() === "null") return { amount: null, currency: null };
  const amount = moneyAmount(text.replace(/[^0-9.]/g, ""));
  if (amount == null) return { amount: null, currency: null };
  let currency: string | null = null;
  if (/CA\$|C\$/.test(text)) currency = "CAD";
  else if (/A\$/.test(text)) currency = "AUD";
  else if (/NZ\$/.test(text)) currency = "NZD";
  else if (/HK\$/.test(text)) currency = "HKD";
  else if (/S\$/.test(text)) currency = "SGD";
  else if (text.includes("£")) currency = "GBP";
  else if (text.includes("€")) currency = "EUR";
  else if (text.includes("¥")) currency = "JPY";
  else currency = VENUE_CURRENCY[(country ?? "").trim().toLowerCase()] ?? null;
  return { amount, currency };
}

/**
 * True when the race condition itself is a claiming race (including optional and maiden claiming).
 * Maiden special weight, straight allowance, starter allowance, and stakes are not.
 */
export function isClaimingRace(...parts: unknown[]): boolean {
  if (parts.some((part) => typeof part === "string" && CLAIMING_TYPES.has(part))) return true;
  const text = parts.filter((part) => typeof part === "string" && part.trim()).join(" · ");
  if (!text) return false;
  if (classCodePrice(text)) return true;
  if (/\bmaiden\s+special\s+weight\b|\bmsw\b/i.test(text) && !CLAIM_WORD.test(text)) return false;
  return CLAIM_WORD.test(text);
}

function claimNumber(raw: string): number | null {
  const n = moneyAmount(raw.replace(/,/g, ""));
  if (n == null || n < 1000) return null;
  return n;
}

/**
 * A claiming price glued into a harness class code: `40000CLM`, `FM20000CLM`, `FM7500CL`.
 * `FMnw7500cd` is an earnings condition, not a claim, and is left out.
 */
function classCodePrice(text: string): ClaimingValue | null {
  const found: number[] = [];
  for (const match of text.matchAll(/(\d{4,7})CLM?(?![A-Za-z])/gi)) {
    const n = claimNumber(match[1]);
    if (n != null) found.push(n);
  }
  const unique = [...new Set(found)];
  if (unique.length !== 1) return null;
  return { price: unique[0], min: unique[0], max: unique[0] };
}

/**
 * A claiming price written in condition text. `CLM 25000`, `Claiming $25,000`, a single
 * `$20,000-$25,000` range next to a claiming word, or a harness class code (`40000CLM`, `FM7500CL`).
 * A purse, a stakes name, an earnings code such as `FMnw7500cd`, or two different prices
 * that are not one range are left null.
 */
export function claimingFromText(...parts: unknown[]): ClaimingValue | null {
  const text = parts.filter((part) => typeof part === "string" && part.trim()).join(" · ");
  if (!text) return null;
  const coded = classCodePrice(text);
  if (!CLAIM_WORD.test(text)) return coded;
  const ranges: Array<[number, number]> = [];
  for (const match of text.matchAll(RANGE_RE)) {
    const a = claimNumber(match[1]);
    const b = claimNumber(match[2]);
    if (a == null || b == null) return null;
    ranges.push(a <= b ? [a, b] : [b, a]);
  }
  const tagged: number[] = [];
  for (const match of text.matchAll(TAGGED_RE)) {
    const n = claimNumber(match[1]);
    if (n == null) return null;
    tagged.push(n);
  }
  if (ranges.length > 1) {
    const [min, max] = ranges[0];
    if (ranges.some(([a, b]) => a !== min || b !== max)) return null;
  }
  if (ranges.length === 1) {
    const [min, max] = ranges[0];
    if (tagged.some((n) => n !== min && n !== max)) return null;
    return { price: min === max ? min : null, min, max };
  }
  const unique = [...new Set(tagged)];
  if (unique.length === 1) return { price: unique[0], min: unique[0], max: unique[0] };
  return coded;
}

function amountsIn(text: string): number[] {
  const found: number[] = [];
  for (const match of text.matchAll(new RegExp(AMOUNT, "gi"))) {
    const n = claimNumber(match[1]);
    if (n != null) found.push(n);
  }
  return found;
}

/**
 * A claiming price in a condition line. Accepts the price after the word (`Claiming $25,000`,
 * `CLM 25000`) and the price Horse Racing Nation prints in front of it (`$12,500 Maiden Claiming`,
 * `$15,000-$10,000 Claiming`). Maiden special weight, allowance, and starter allowance stay null.
 * A dollar amount with no claiming word is not a claim.
 */
export function claimingFromCondition(text: unknown): ClaimingValue | null {
  if (typeof text !== "string" || !text.trim()) return null;
  if (!isClaimingRace(text)) return null;
  const tagged = claimingFromText(text);
  if (tagged) return tagged;
  const at = text.search(CLAIM_WORD);
  if (at < 0) return null;
  const head = text.slice(0, at);
  const range = new RegExp(String.raw`${AMOUNT}\s*(?:-|–|—|\bto\b)\s*${AMOUNT}`, "i").exec(head);
  if (range) {
    const a = claimNumber(range[1]);
    const b = claimNumber(range[2]);
    if (a == null || b == null) return null;
    const rest = amountsIn(head).filter((n) => n !== a && n !== b);
    if (rest.length) return null;
    const min = Math.min(a, b);
    const max = Math.max(a, b);
    return { price: min === max ? min : null, min, max };
  }
  const unique = [...new Set(amountsIn(head))];
  if (unique.length !== 1) return null;
  return { price: unique[0], min: unique[0], max: unique[0] };
}

/** Per-runner tags, kept only on a claiming race. Zero is "not in to be claimed", not a price. */
export function claimingFromRunners(isClaiming: boolean, prices: unknown[]): { race: ClaimingValue; perRunner: Array<number | null> } {
  const perRunner = prices.map((price) => moneyAmount(price));
  if (!isClaiming) return { race: { price: null, min: null, max: null }, perRunner: perRunner.map(() => null) };
  const tagged = perRunner.filter((price): price is number => price != null);
  if (!tagged.length) return { race: { price: null, min: null, max: null }, perRunner };
  const min = Math.min(...tagged);
  const max = Math.max(...tagged);
  return { race: { price: min === max ? min : null, min, max }, perRunner };
}

export function formatPurse(amount: number | null, currency: string | null): string | null {
  if (amount == null) return null;
  const n = amount.toLocaleString("en-US");
  if (!currency) return n;
  const symbol = SYMBOL[currency];
  return symbol ? `${symbol}${n}` : `${currency} ${n}`;
}

export function presentRaceMoney(input: {
  purse?: unknown;
  currency?: unknown;
  purseCurrency?: unknown;
  claimingPrice?: unknown;
  claimingPriceMin?: unknown;
  claimingPriceMax?: unknown;
} | null | undefined): RaceMoneyFields {
  const purse = moneyAmount(input?.purse);
  const purseCurrency = purse == null ? null : currencyCode(input?.purseCurrency) ?? currencyCode(input?.currency);
  const price = moneyAmount(input?.claimingPrice);
  const min = moneyAmount(input?.claimingPriceMin);
  const max = moneyAmount(input?.claimingPriceMax);
  return {
    purse,
    purseCurrency,
    purseFormatted: formatPurse(purse, purseCurrency),
    claimingPrice: price,
    claimingPriceMin: min ?? price,
    claimingPriceMax: max ?? price,
  };
}

/** Race-level claiming from runner tags when the race is a claimer, otherwise from unambiguous condition text. */
export function resolveClaiming(input: {
  type?: unknown;
  texts?: unknown[];
  runnerPrices?: unknown[];
}): { isClaiming: boolean; race: ClaimingValue; perRunner: Array<number | null> } {
  const texts = input.texts ?? [];
  const isClaiming = isClaimingRace(input.type, ...texts);
  const fromRunners = claimingFromRunners(isClaiming, input.runnerPrices ?? []);
  if (!isClaiming) return { isClaiming: false, race: fromRunners.race, perRunner: fromRunners.perRunner };
  if (fromRunners.race.min != null) return { isClaiming: true, ...fromRunners };
  const fromText = claimingFromText(...texts);
  return { isClaiming: true, race: fromText ?? { price: null, min: null, max: null }, perRunner: fromRunners.perRunner };
}
