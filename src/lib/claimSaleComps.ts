/**
 * Claim Game sale comps. Value-report prices arrive as integers, numeric
 * strings, "$45,000", "25k", "$260K", "$1.25M", or catalog lines such as
 * "KEESEP'24 hip 12 $90,000" and "OBSMAR'22 $260K".
 * RNA, withdrawn, and out prices are not sold comps.
 */

export type ClaimSaleComp = {
  priceUsd: number;
  text: string;
  source: "max_sale_price" | "sales_pq" | "catalog_sales" | "why_value";
};

const MAX_USD = 2_000_000_000;
const RNA = /\b(?:rna|r\.n\.a\.|withdrawn|out of sale|not sold|passed)\b/i;

function finiteUsd(value: number, allowZero = false) {
  if (!Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  if (rounded < 0 || rounded > MAX_USD) return null;
  if (!allowZero && rounded === 0) return null;
  return rounded;
}

function scaledUsd(amount: number, suffix: string | undefined, allowZero = false) {
  const unit = (suffix ?? "").toLowerCase();
  const scaled = unit === "m" ? amount * 1_000_000 : unit === "k" ? amount * 1000 : amount;
  return finiteUsd(scaled, allowZero);
}

/** Parse a stored money field: 25000, "25000", "25000.00", "$25,000", "25k", "$260K", "$1.25M". */
export function parseClaimMoney(value: unknown): number | null {
  if (typeof value === "number") return finiteUsd(value, true);
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (!raw) return null;
  const compact = raw.replace(/[$,\s]/g, "");
  const suffixed = compact.match(/^(-?\d+(?:\.\d+)?)([km])$/i);
  if (suffixed) return scaledUsd(Number(suffixed[1]), suffixed[2], true);
  if (/^-?\d+(?:\.\d+)?$/.test(compact)) return finiteUsd(Number(compact), true);
  const amounts = amountsInText(raw);
  return amounts.length ? Math.max(...amounts) : null;
}

function amountsInText(text: string) {
  const found: number[] = [];
  // Dollar amounts must consume a trailing K/M so "$260K" is 260000, not 260.
  const pattern = /\$\s*(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)\s*([kKmM])?(?![A-Za-z])|\b(\d+(?:\.\d+)?)\s*([kKmM])\b/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    const before = text.slice(Math.max(0, match.index - 18), match.index);
    if (RNA.test(before)) continue;
    const amount = match[1]
      ? scaledUsd(Number(match[1].replace(/,/g, "")), match[2])
      : scaledUsd(Number(match[3]), match[4]);
    if (amount != null) found.push(amount);
  }
  return found;
}

/** Highest sold price written in a real-world comp string. */
export function parseClaimSaleUsd(value: unknown): number | null {
  if (typeof value === "number") return finiteUsd(value);
  if (typeof value !== "string") return parseClaimMoney(value);
  const raw = value.replace(/\s+/g, " ").trim();
  if (!raw) return null;
  const compact = raw.replace(/[$,\s]/g, "");
  if (/^-?\d+(?:\.\d+)?[km]?$/i.test(compact)) return parseClaimMoney(raw);
  const amounts = amountsInText(raw);
  if (!amounts.length) return null;
  return Math.max(...amounts);
}

function pushComp(into: ClaimSaleComp[], priceUsd: number | null, text: string, source: ClaimSaleComp["source"]) {
  if (priceUsd == null || priceUsd <= 0) return;
  if (into.some((item) => item.priceUsd === priceUsd && item.source === source)) return;
  into.push({ priceUsd, text: text.slice(0, 240), source });
}

export function collectClaimSaleComps(input: {
  maxSalePriceUsd?: unknown;
  salesPq?: unknown;
  catalogSales?: unknown;
  whyValue?: unknown;
}): ClaimSaleComp[] {
  const comps: ClaimSaleComp[] = [];
  const max = parseClaimSaleUsd(input.maxSalePriceUsd);
  if (max != null) pushComp(comps, max, `Sold $${max.toLocaleString("en-US")}`, "max_sale_price");
  const salesPq = typeof input.salesPq === "string" ? input.salesPq.trim() : "";
  if (salesPq) pushComp(comps, parseClaimSaleUsd(salesPq), salesPq, "sales_pq");
  const catalog = typeof input.catalogSales === "string" ? input.catalogSales.trim() : "";
  if (catalog) pushComp(comps, parseClaimSaleUsd(catalog), catalog, "catalog_sales");
  const why = typeof input.whyValue === "string" ? input.whyValue.trim() : "";
  if (!comps.length && why) {
    const saleBits = why.split(/[.;]/).filter((part) => /\b(?:sold|sale|auction|yearling|weanling|kee(?:sep|nov)|obs|fasig|tattersall)\b/i.test(part)
      && !/\b(?:earn(?:ed|ings)?|purse|tag|claim(?:ing)?)\b/i.test(part));
    for (const part of saleBits) pushComp(comps, parseClaimSaleUsd(part), part.trim(), "why_value");
  }
  return comps.sort((left, right) => right.priceUsd - left.priceUsd);
}

export function maxClaimSaleUsd(input: {
  maxSalePriceUsd?: unknown;
  salesPq?: unknown;
  catalogSales?: unknown;
  whyValue?: unknown;
}): number | null {
  const comps = collectClaimSaleComps(input);
  return comps.length ? comps[0]!.priceUsd : null;
}
