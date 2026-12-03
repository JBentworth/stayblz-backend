/**
 * Canadian race money in US dollars (user, 2026-12-04: "For currency, convert it to USD"): FormFav and the tracks give
 * claiming prices and purses at Canadian tracks in Canadian dollars.
 *
 * Rates: the Bank of Canada's daily average (Valet API, free, no key: https://www.bankofcanada.ca/valet-api-how-to/),
 * one call every 12 hours for the last 400 days. A race uses the rate of its own day, or the last one before it
 * (weekends, holidays, races still to come), so an old price doesn't move. Without any rate the amount stays in Canadian
 * dollars and says so (`currency: "CAD"`): it must never be shown as US dollars.
 */
import type { ClaimPrice, Money } from "./formFavConditions";

const URL_BASE = "https://www.bankofcanada.ca/valet/observations/FXCADUSD/json";
const FRESH_MS = 12 * 3_600_000;
const RETRY_MS = 10 * 60_000;
const DAYS = 400;

let rates: [date: string, usd: number][] = []; // oldest first
let nextAt = 0;
let loading: Promise<void> | null = null;
let fetcher: ((url: string) => Promise<Response>) | null = null;

/** For tests: a fake bank (null: none), and no rates. */
export function setRateFetch(fn: typeof fetcher) {
  fetcher = fn;
  rates = [];
  nextAt = 0;
  loading = null;
}

async function load() {
  nextAt = Date.now() + RETRY_MS;
  try {
    const from = new Date(Date.now() - DAYS * 86_400_000).toISOString().slice(0, 10);
    const res = await (fetcher ?? ((url: string) => fetch(url, { signal: AbortSignal.timeout(10_000) })))(`${URL_BASE}?start_date=${from}`);
    const body: any = res.ok ? await res.json() : null;
    const found = (Array.isArray(body?.observations) ? body.observations : [])
      .map((o: any): [string, number] => [String(o?.d ?? ""), Number(o?.FXCADUSD?.v)])
      // Outside 0.4–1.2 it isn't this rate (it was 0.62–1.10 in the last 40 years).
      .filter(([d, v]: [string, number]) => /^\d{4}-\d{2}-\d{2}$/.test(d) && v > 0.4 && v < 1.2)
      .sort(([a]: [string, number], [b]: [string, number]) => a.localeCompare(b));
    if (!found.length) return;
    rates = found;
    nextAt = Date.now() + FRESH_MS;
  } catch {
    // the last rates we have still do
  }
}
/** Reads the rates when they're due. Waits at most `ms`, and not at all while there are older ones. */
export async function ensureRates(ms = 2000): Promise<void> {
  if (process.env.NODE_ENV === "test" && !fetcher) return;
  if (!loading && Date.now() >= nextAt)
    loading = load().finally(() => {
      loading = null;
    });
  if (!loading || rates.length) return;
  let timer: NodeJS.Timeout;
  await Promise.race([loading, new Promise<void>((r) => (timer = setTimeout(r, ms)))]).finally(() => clearTimeout(timer));
}

/** US dollars for one Canadian dollar on that day, or null. */
export function cadRate(date: string): number | null {
  for (let i = rates.length - 1; i >= 0; i--) if (rates[i][0] <= date) return rates[i][1];
  return rates[0]?.[1] ?? null;
}

/** Money as the API gives it: US dollars, with the Canadian amount kept for a Canadian track. */
export function inUsd<T extends Money>(money: T, country: string | null | undefined, date: string): T;
export function inUsd<T extends Money>(money: T | null, country: string | null | undefined, date: string): T | null;
export function inUsd<T extends Money>(money: T | null, country: string | null | undefined, date: string): T | null {
  if (!money || country !== "ca" || money.original || money.currency) return money;
  const rate = cadRate(date);
  if (!rate) return { ...money, currency: "CAD" };
  return { ...money, min: Math.round(money.min * rate), max: Math.round(money.max * rate), original: { min: money.min, max: money.max } };
}

/**
 * Is `now` a lower price than `before`? Both as inUsd gives them. For a range, under all of it: FormFav doesn't say which
 * end a horse ran for. Two Canadian prices are compared in Canadian dollars; a Canadian and a US one in US dollars, where
 * only 10% or more counts (less can be the exchange rate).
 */
export function isLower(now: ClaimPrice, before: ClaimPrice): boolean {
  const cad = (p: ClaimPrice) => p.original ?? (p.currency === "CAD" ? p : null);
  const [a, b] = [cad(now), cad(before)];
  if (a && b) return a.max < b.min;
  if (!a && !b) return now.max < before.min;
  if (now.currency || before.currency) return false;
  return now.max <= before.min * 0.9;
}
