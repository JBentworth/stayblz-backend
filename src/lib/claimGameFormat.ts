/**
 * Claim Game card formatting: catalog sales, watch-outs, first-dam lines,
 * and a finished no-comps status. Nothing here talks to the database.
 */

export type CatalogSale = {
  sale: string | null;
  hip: string | null;
  date: string | null;
  price: string | null;
  source: string | null;
};

export type FormattedSalesHistory = {
  salesPq: string | null;
  catalogSales: string | null;
  catalogSale: CatalogSale | null;
  maxSalePriceUsd: number | null;
};

export type CompsStatus = "ready" | "none" | "pending";

function text(value: unknown): string | null {
  if (typeof value !== "string") return value == null ? null : String(value).trim() || null;
  const trimmed = value.replace(/\s+/g, " ").trim();
  return trimmed || null;
}

function pythonishObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    // Stored catalog rows sometimes arrive as a Python dict string.
  }
  const fields: Record<string, unknown> = {};
  const pattern = /['"]([A-Za-z_][\w]*)['"]\s*:\s*(?:'([^']*)'|"([^"]*)"|([^,}]+))/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(trimmed))) {
    const value = (match[2] ?? match[3] ?? match[4] ?? "").trim();
    fields[match[1]!] = value === "None" ? null : value;
  }
  return Object.keys(fields).length ? fields : null;
}

/** Parse a catalog sale stored as an object, JSON, or a Python-dict-looking string. */
export function parseCatalogSale(value: unknown): CatalogSale | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const row = value as Record<string, unknown>;
    const sale = {
      sale: text(row.sale ?? row.sale_name ?? row.saleName),
      hip: text(row.hip ?? row.hip_number ?? row.hipNumber),
      date: text(row.date ?? row.sale_date ?? row.saleDate),
      price: text(row.price ?? row.sale_price ?? row.salePrice),
      source: text(row.source ?? row.url),
    };
    return sale.sale || sale.hip || sale.date || sale.price || sale.source ? sale : null;
  }
  const raw = text(value);
  if (!raw) return null;
  const parsed = pythonishObject(raw);
  return parsed ? parseCatalogSale(parsed) : null;
}

/** Readable catalog-sale line. A Python dict never comes back as the display text. */
export function formatCatalogSale(value: unknown): string | null {
  const sale = parseCatalogSale(value);
  if (sale) {
    const parts = [
      sale.sale,
      sale.hip ? `Hip ${sale.hip}` : null,
      sale.date,
      sale.price && !/^not shown$/i.test(sale.price) ? sale.price : sale.price ? "price not shown" : null,
    ].filter((part): part is string => !!part);
    return parts.length ? parts.join(" · ") : null;
  }
  const raw = text(value);
  if (!raw || raw.startsWith("{")) return null;
  return raw;
}

export function formatSalesHistory(history: unknown): FormattedSalesHistory | null {
  if (!history || typeof history !== "object") return null;
  const row = history as Record<string, unknown>;
  const salesPq = text(row.salesPq ?? row.sales_pq);
  const catalogRaw = row.catalogSales ?? row.catalog_sales;
  const catalogSale = parseCatalogSale(row.catalogSale ?? row.catalog_sale) ?? parseCatalogSale(catalogRaw);
  const catalogSales = formatCatalogSale(catalogSale ?? catalogRaw);
  const max = row.maxSalePriceUsd ?? row.max_sale_price_usd;
  const maxSalePriceUsd = typeof max === "number" && Number.isFinite(max) ? max : null;
  if (!salesPq && !catalogSales && !catalogSale && maxSalePriceUsd == null) return null;
  return { salesPq, catalogSales, catalogSale, maxSalePriceUsd };
}

export function dedupeSaleLines(value: unknown): string | null {
  const raw = text(value);
  if (!raw) return null;
  const kept: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(/\s*·\s*/)) {
    const line = part.trim();
    if (!line) continue;
    const key = line.toLowerCase().replace(/[^a-z0-9$]+/g, " ").trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    kept.push(line);
  }
  return kept.length ? kept.join(" · ") : null;
}

export function dedupeSaleComps<T extends { priceUsd?: number | null; text?: string | null }>(comps: T[] | null | undefined): T[] {
  if (!Array.isArray(comps)) return [];
  const kept: T[] = [];
  const seen = new Set<string>();
  for (const comp of comps) {
    const price = typeof comp?.priceUsd === "number" ? String(comp.priceUsd) : "";
    const label = text(comp?.text)?.toLowerCase() ?? "";
    const key = `${price}|${label}`;
    if (seen.has(key) || (price && [...seen].some((item) => item.startsWith(`${price}|`)))) continue;
    seen.add(key);
    kept.push(comp);
  }
  return kept;
}

export function withoutRepeatedSaleText(value: unknown, salesText: unknown): string | null {
  const raw = text(value);
  const sales = text(salesText);
  if (!raw) return null;
  if (!sales) return raw;
  const saleKeys = new Set(
    sales.split(/\s*·\s*/).map((part) => part.toLowerCase().replace(/[^a-z0-9$]+/g, " ").trim()).filter(Boolean),
  );
  const kept = raw.split(/(?<=\.)\s+|\n+/).map((part) => part.trim()).filter((part) => {
    if (!part) return false;
    const key = part.toLowerCase().replace(/[^a-z0-9$]+/g, " ").trim();
    if (saleKeys.has(key)) return false;
    return ![...saleKeys].some((sale) => sale.length >= 8 && key.includes(sale));
  });
  return kept.length ? kept.join(" ") : null;
}

export function salesHistoryTextFor(history: unknown): string | null {
  const sales = formatSalesHistory(history);
  if (!sales) return dedupeSaleLines(typeof history === "string" ? history : null);
  return dedupeSaleLines([sales.salesPq, sales.catalogSales].filter(Boolean).join(" · "));
}

function clipAtBoundary(value: string, max: number) {
  if (value.length <= max) return value;
  const sliced = value.slice(0, max);
  const cut = Math.max(sliced.lastIndexOf(" "), sliced.lastIndexOf("|"), sliced.lastIndexOf(";"), sliced.lastIndexOf(","));
  const kept = (cut >= Math.floor(max * 0.6) ? sliced.slice(0, cut) : sliced).replace(/[\s|,;:(-]+$/g, "").trim();
  return kept || sliced.trim();
}

function isChartLine(line: string) {
  return (line.match(/\|/g) ?? []).length >= 3;
}

function isWatchOutFragment(line: string) {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (/\($/.test(trimmed)) return true;
  if (/^(?:mcl|market st)$/i.test(trimmed)) return true;
  if (/\bMarket St$/i.test(trimmed) && trimmed.length < 24) return true;
  if (/\bIracebeth\s*\($/i.test(trimmed)) return true;
  return false;
}

/** Drop clipped chart fragments and keep complete watch-out lines. */
export function cleanWatchOuts(value: unknown, max = 160): string | null {
  const raw = typeof value === "string" ? value : value == null ? "" : String(value);
  if (!raw.trim()) return null;
  const kept: string[] = [];
  for (const part of raw.split(/\n+/)) {
    const line = part.replace(/\s+/g, " ").trim();
    if (!line || isChartLine(line) || isWatchOutFragment(line)) continue;
    const clipped = clipAtBoundary(line, max);
    if (!clipped || isWatchOutFragment(clipped) || isChartLine(clipped)) continue;
    if (!kept.includes(clipped)) kept.push(clipped);
  }
  return kept.length ? kept.join("\n") : null;
}

export function dedupeRepeatedText(value: unknown): string | null {
  const raw = text(value);
  if (!raw) return null;
  const parts = raw.split(/\s*(?:·|\n)\s*/).map((part) => part.trim()).filter(Boolean);
  const kept: string[] = [];
  const seen = new Set<string>();
  for (const part of parts.length ? parts : [raw]) {
    const key = part.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    kept.push(part);
  }
  let joined = kept.join(" · ");
  const half = Math.floor(joined.length / 2);
  if (joined.length >= 24 && joined.slice(0, half).trim() === joined.slice(half).trim()) {
    joined = joined.slice(0, half).trim();
  }
  return joined || raw;
}

export function stripDamLabel(value: unknown): string | null {
  const raw = dedupeRepeatedText(value);
  if (!raw) return null;
  const stripped = raw.replace(/^(?:dam'?s record|first dam)(?:\s*\([^)]*\))?\s*:\s*/i, "").trim();
  return stripped || raw;
}

/** Labeled first-dam line for cards that currently show the record with no heading. */
export function firstDamLine(record: unknown, damName?: unknown): string | null {
  const body = stripDamLabel(record);
  if (!body) return null;
  const name = text(damName);
  return name ? `First dam (${name}): ${body}` : `First dam: ${body}`;
}

export function blackTypeNotesWithoutDam(notes: unknown, damRecord: unknown, damName?: unknown): string | null {
  const raw = typeof notes === "string" ? notes : notes == null ? "" : String(notes);
  if (!raw.trim()) return null;
  const record = stripDamLabel(damRecord);
  const labeled = firstDamLine(damRecord, damName);
  const kept: string[] = [];
  for (const part of raw.split(/\n+/)) {
    const line = part.replace(/\s+/g, " ").trim();
    if (!line) continue;
    const stripped = stripDamLabel(line);
    if (record && stripped && stripped.toLowerCase() === record.toLowerCase()) continue;
    if (labeled && line.toLowerCase() === labeled.toLowerCase()) continue;
    if (/^first dam\b/i.test(line) && record && line.toLowerCase().includes(record.toLowerCase())) continue;
    if (!kept.includes(line)) kept.push(line);
  }
  return kept.length ? kept.join("\n") : null;
}

export function compsStatusFor(input: {
  compCount?: number | null;
  comps?: unknown;
  commercialValueEstimate?: unknown;
  commercialResolved?: boolean | null;
  stayblzScore?: number | null;
}): CompsStatus {
  const count = typeof input.compCount === "number"
    ? input.compCount
    : Array.isArray(input.comps) ? input.comps.length : 0;
  if (count > 0 || input.commercialValueEstimate) return "ready";
  if (input.commercialResolved === true || typeof input.stayblzScore === "number") return "none";
  return "pending";
}

const TARGET_LIST_DROP = new Set([
  "value", "photo", "trainerTrackStats", "whatsGood", "whatsNotGood",
  "sireSaleComps", "careerStartsDetail", "workouts", "profileCareer", "verifiedPhoto",
  "scoutBrief", "summaryNotes", "blackTypeNotes", "riskNotes", "matchReasons",
]);

const TARGET_ENTRY_FIELDS = [
  "horseKey", "horseName", "raceDate", "trackName", "raceNumber", "claimingPrice", "trainer",
  "stayblzProfileUrl", "stayblzScore", "comps", "compCount", "compsStatus", "salesHistoryText",
  "firstDamText", "firstDamLine", "commercialValueEstimate",
] as const;

function pickFields(source: Record<string, unknown>, fields: readonly string[]) {
  const next: Record<string, unknown> = {};
  for (const field of fields) {
    if (source[field] !== undefined) next[field] = source[field];
  }
  return next;
}

/** Slim My Targets / watchlist card. Full detail stays on GET /watchlist/:id. */
export function slimTargetItem(item: Record<string, unknown>) {
  const sales = formatSalesHistory(item.salesHistory);
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(item)) {
    if (TARGET_LIST_DROP.has(key)) continue;
    if (key === "entry") continue;
    next[key] = value;
  }
  if (sales) {
    next.salesHistory = sales;
    next.salesHistoryText = salesHistoryTextFor(sales) ?? item.salesHistoryText ?? null;
  }
  const damRecord = item.firstDamText ?? item.damBlackTypeText;
  next.firstDamLine = item.firstDamLine ?? firstDamLine(damRecord, item.dam);
  next.firstDamText = firstDamLine(damRecord, item.dam) ?? item.firstDamText ?? null;
  next.damBlackTypeText = stripDamLabel(item.damBlackTypeText) ?? stripDamLabel(damRecord);
  if (next.salesHistoryText) next.salesHistoryText = dedupeSaleLines(next.salesHistoryText);
  if (typeof next.whySummary === "string") next.whySummary = withoutRepeatedSaleText(next.whySummary, next.salesHistoryText) ?? next.whySummary;
  next.compsStatus = item.compsStatus ?? compsStatusFor({
    compCount: typeof item.compCount === "number" ? item.compCount : null,
    comps: item.comps,
    commercialValueEstimate: item.commercialValueEstimate,
    stayblzScore: typeof item.stayblzScore === "number" ? item.stayblzScore : typeof item.pickScore === "number" ? item.pickScore : null,
  });
  const entry = item.entry && typeof item.entry === "object" ? item.entry as Record<string, unknown> : null;
  if (entry) {
    next.entry = pickFields({
      ...entry,
      firstDamLine: entry.firstDamLine ?? next.firstDamLine,
      firstDamText: next.firstDamText,
      compsStatus: entry.compsStatus ?? next.compsStatus,
      salesHistoryText: next.salesHistoryText ?? entry.salesHistoryText,
    }, TARGET_ENTRY_FIELDS);
  }
  next.detailPath = item.id ? `/api/claim-game/watchlist/${item.id}` : null;
  return next;
}
