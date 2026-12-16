/**
 * Two catalogs that cover one section must say the same thing.
 * Whitespace and a line-wrap hyphen are ignored. A newer book that only adds produce
 * or raises earnings is kept, with both dates. Any other change blocks the page.
 */
import { auctionNameKey } from "./facts";

export type SectionSourceRef = {
  sale: string;
  hip: string;
  date: string;
  url: string;
};

export type Reconcile = { kind: "same" } | { kind: "newer-adds"; dates: string[] } | { kind: "conflict" };

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** Compare catalog text after collapsing whitespace, including line breaks. The words themselves stay. */
export function whitespaceNorm(text: string): string {
  return text.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
}

/** A sale day, a catalog month, or "Month YYYY". A fetch time and a bare foaling year are not catalog dates. */
export function isCatalogDate(value: string): boolean {
  const date = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) return true;
  if (/^\d{4}-\d{2}$/.test(date)) return true;
  return /^(January|February|March|April|May|June|July|August|September|October|November|December)\s+20\d{2}$/.test(date);
}

/** `YYYY-MM-DD` or `YYYY-MM` so two catalog dates can be ordered. */
export function catalogDateKey(value: string): string {
  const date = value.trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(date)) return date.slice(0, 10);
  if (/^\d{4}-\d{2}$/.test(date)) return date;
  const named = date.match(/^(January|February|March|April|May|June|July|August|September|October|November|December)\s+(20\d{2})$/);
  if (!named) return "";
  return `${named[2]}-${String(MONTHS.indexOf(named[1]!) + 1).padStart(2, "0")}`;
}

export function asOfLabel(date: string): string {
  const key = catalogDateKey(date);
  const month = key.match(/^(20\d{2})-(\d{2})/);
  if (!month) return "";
  const name = MONTHS[Number(month[2]) - 1];
  if (!name) return "";
  const day = date.trim().match(/^(20\d{2})-(\d{2})-(\d{2})$/);
  if (day) return `current as of ${name} ${Number(day[3])}, ${day[1]}`;
  return `current as of ${name} ${month[1]}`;
}

/**
 * Words used to compare two catalogs. Line wrap, a hyphen split across a line, catalog
 * abbreviations, and page footers do not count. Dollar amounts are kept unless foldMoney is set.
 */
export function sectionCompareKey(text: string, foldMoney = false): string {
  let value = text.replace(/\u00a0/g, " ");
  value = value.replace(/([A-Za-z0-9])-\s+([A-Za-z])/g, "$1$2");
  value = value.replace(/([A-Za-z0-9])-([A-Za-z0-9])/g, "$1$2");
  value = value.replace(/\b(?:embryo transfer|qdata(?:\s+custom\s+catalogs)?\s+\d{1,2}\/\d{4}|accredited\s+[a-z .'-]{2,40}-bred)\b\.?/gi, " ");
  value = value.replace(/\bFut\./gi, "Futurity");
  value = value.replace(/\bInv\./gi, "Invitational");
  value = value.replace(/\bJuv\./gi, "Juvenile");
  value = value.replace(/\bMem\./gi, "Memorial");
  value = value.replace(/\bChamp\./gi, "Championship");
  value = value.replace(/\bFnl\./gi, "finalist");
  value = value.replace(/\bChlg\./gi, "challenge");
  if (foldMoney) value = value.replace(/\$[0-9][0-9,]*/g, " ");
  value = value.replace(/\bdam of \d+ foals?\b/gi, "dam of N foals");
  value = value.toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
  value = value.replace(/\b(fnl|fut|si)(?=[a-z])/g, "$1 ");
  value = value
    .split(" ")
    .flatMap((token) => {
      if (token === "fut") return ["futurity"];
      if (token === "fnl") return ["finalist"];
      if (token === "chlg") return ["challenge"];
      if (token === "juv") return ["juvenile"];
      if (token === "qual") return ["qualified"];
      if (token === "okbred") return ["oklahoma", "bred"];
      if (token === "nm") return ["new", "mexico"];
      if (token === "okla") return ["oklahoma"];
      return [token];
    })
    .join(" ");
  return value.replace(/\s+/g, " ").trim();
}

function sameBag(left: string, right: string): boolean {
  const a = left.split(" ").filter(Boolean).sort();
  const b = right.split(" ").filter(Boolean).sort();
  return a.length === b.length && a.every((token, index) => token === b[index]);
}

function isTokenPrefix(shorter: string[], longer: string[]): boolean {
  if (!shorter.length || shorter.length >= longer.length) return false;
  return shorter.every((token, index) => token === longer[index]);
}

export function reconcileSections(older: { text: string; date: string }, newer: { text: string; date: string }): Reconcile {
  const olderKey = sectionCompareKey(older.text);
  const newerKey = sectionCompareKey(newer.text);
  if (olderKey === newerKey || sameBag(olderKey, newerKey)) return { kind: "same" };
  const olderMoney = sectionCompareKey(older.text, true);
  const newerMoney = sectionCompareKey(newer.text, true);
  if (olderMoney === newerMoney || sameBag(olderMoney, newerMoney)) {
    return { kind: "newer-adds", dates: uniqueDates(older.date, newer.date) };
  }
  if (olderMoney.replace(/ /g, "") === newerMoney.replace(/ /g, "")) return { kind: "same" };
  const olderTokens = olderMoney.split(" ").filter(Boolean);
  const newerTokens = newerMoney.split(" ").filter(Boolean);
  if (isTokenPrefix(olderTokens, newerTokens) || isTokenPrefix(newerTokens, olderTokens)) {
    return { kind: "newer-adds", dates: uniqueDates(older.date, newer.date) };
  }
  const aligned = alignTokens(olderTokens, newerTokens);
  if (aligned === "conflict") return { kind: "conflict" };
  if (aligned === "same") return { kind: "same" };
  return { kind: "newer-adds", dates: uniqueDates(older.date, newer.date) };
}

const FUNCTION_WORD = new Set(["in", "the", "a", "an", "of", "and", "to"]);

function alignTokens(older: string[], newer: string[]): "same" | "adds" | "conflict" {
  let at = 0;
  const extra: string[] = [];
  for (const token of older) {
    while (at < newer.length && newer[at] !== token) {
      extra.push(newer[at]!);
      at += 1;
    }
    if (at >= newer.length) return "conflict";
    at += 1;
  }
  extra.push(...newer.slice(at));
  if (!extra.length) return "same";
  if (extra.every((token) => FUNCTION_WORD.has(token))) return "same";
  return "adds";
}

function uniqueDates(...dates: string[]): string[] {
  return [...new Set(dates.filter(Boolean))];
}

export type SectionVerdict = {
  ok: true;
  text: string;
  dates: string[];
  provenance: SectionSourceRef;
};

/** When two or more catalogs have the section, they must agree or the newer one may only add produce or earnings. */
export function crossCheckSection(copies: { text: string; source: SectionSourceRef }[]): SectionVerdict | { conflict: true; official: SectionSourceRef[] } {
  const usable = copies.filter((copy) => copy.text.trim());
  if (!usable.length) return { conflict: true, official: [] };
  const ordered = [...usable].sort((a, b) => catalogDateKey(a.source.date).localeCompare(catalogDateKey(b.source.date)));
  let winner = ordered[0]!;
  const dates = [winner.source.date];
  for (const next of ordered.slice(1)) {
    const older = catalogDateKey(winner.source.date) <= catalogDateKey(next.source.date) ? winner : next;
    const newer = older === winner ? next : winner;
    const result = reconcileSections({ text: older.text, date: older.source.date }, { text: newer.text, date: newer.source.date });
    if (result.kind === "conflict") return { conflict: true, official: ordered.map((copy) => copy.source) };
    const olderLen = sectionCompareKey(older.text, true).length;
    const newerLen = sectionCompareKey(newer.text, true).length;
    winner = newerLen >= olderLen ? newer : older;
    if (result.kind === "newer-adds") dates.push(...result.dates);
    else dates.push(next.source.date);
  }
  return {
    ok: true,
    text: winner.text.trim(),
    dates: uniqueDates(...dates),
    provenance: winner.source,
  };
}

/** True when the shorter catalog text is already contained in the longer one. */
export function textIsPrefix(shorter: string, longer: string): boolean {
  const left = sectionCompareKey(shorter, true).split(" ").filter(Boolean);
  const right = sectionCompareKey(longer, true).split(" ").filter(Boolean);
  if (!left.length) return true;
  if (left.length >= right.length) return sectionCompareKey(shorter, true) === sectionCompareKey(longer, true);
  return isTokenPrefix(left, right);
}

/** Horse names compared without a year in parentheses. */
export function samePedigreeName(left: string, right: string): boolean {
  const key = (name: string) => auctionNameKey(name.replace(/\(\d{4}\)/g, " "));
  return !!key(left) && key(left) === key(right);
}
