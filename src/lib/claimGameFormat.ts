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

export type AuctionSaleRow = {
  name: string | null;
  date: string | null;
  hip: string | null;
  price: string | null;
  status: string | null;
  text: string;
};

const SALE_MONTHS: Record<string, string> = {
  jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
  jul: "07", aug: "08", sep: "09", sept: "09", oct: "10", nov: "11", dec: "12",
  january: "01", february: "02", march: "03", april: "04", june: "06",
  july: "07", august: "08", september: "09", october: "10", november: "11", december: "12",
};

const SALE_VENUES: [RegExp, string][] = [
  [/keeneland|\bkee(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)?\b/i, "keeneland"],
  [/saratoga|\bsar(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)?\b|new york bred|ny[- ]bred/i, "saratoga"],
  [/\bobs(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)?\b|ocala/i, "obs"],
  [/fasig(?:-|\s)?tipton|\bfasig\b|\bft[a-z]{1,3}\b/i, "fasig"],
  [/barretts|\bbar(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b/i, "barretts"],
  [/\btexas\b|\btex(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b/i, "texas"],
  [/ruidoso|\brui(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b/i, "ruidoso"],
  [/heritage(?:\s+place)?|\bher(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b/i, "heritage"],
  [/los alamitos|\blrc\b/i, "alamitos"],
];

function saleVenue(value: string | null | undefined) {
  const raw = value ?? "";
  for (const [pattern, venue] of SALE_VENUES) {
    if (pattern.test(raw)) return venue;
  }
  return null;
}

function saleMonthYear(value: string | null | undefined) {
  const raw = (value ?? "").trim();
  if (!raw) return null;
  const iso = raw.match(/\b(20\d{2})-(\d{2})(?:-\d{2})?\b/);
  if (iso) return `${iso[1]}-${iso[2]}`;
  const named = raw.match(/\b(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)\.?\s+(20\d{2}|\d{2})\b/i);
  if (named) {
    const month = SALE_MONTHS[named[1]!.toLowerCase()];
    const year = named[2]!.length === 2 ? `20${named[2]}` : named[2]!;
    return month ? `${year}-${month}` : null;
  }
  const code = raw.toUpperCase().match(/\b([A-Z]{2,5})(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|SEPT|OCT|NOV|DEC)(?:'?|\s+)?(\d{2}|\d{4})?\b/);
  if (!code) return null;
  const month = SALE_MONTHS[code[2]!.toLowerCase()];
  if (!month) return null;
  const year = code[3] ? (code[3].length === 2 ? `20${code[3]}` : code[3]) : "";
  return year ? `${year}-${month}` : `-${month}`;
}

function saleIdentity(row: AuctionSaleRow) {
  const blob = [row.name, row.date, row.text].filter(Boolean).join(" ");
  const venue = saleVenue(row.name) ?? saleVenue(blob);
  const when = saleMonthYear(row.date) ?? saleMonthYear(blob);
  return { hip: (row.hip ?? "").toLowerCase(), venue, when };
}

function saleCodeOf(row: AuctionSaleRow) {
  const blob = `${row.name ?? ""} ${row.text ?? ""}`.toUpperCase();
  const match = blob.match(/\b([A-Z]{2,5}(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|SEPT|OCT|NOV|DEC)'?\d{0,4})\b/);
  return match ? match[1]!.replace(/'/g, "") : null;
}

function sameRecognizedMonth(left: string, right: string) {
  if (left.slice(-2) !== right.slice(-2)) return false;
  const yearA = left.startsWith("-") ? "" : left.slice(0, 4);
  const yearB = right.startsWith("-") ? "" : right.slice(0, 4);
  return !yearA || !yearB || yearA === yearB;
}

function sameDistinctSale(left: AuctionSaleRow, right: AuctionSaleRow) {
  const codeA = saleCodeOf(left);
  const codeB = saleCodeOf(right);
  if (codeA && codeB && codeA === codeB) return true;
  const a = saleIdentity(left);
  const b = saleIdentity(right);
  if (!a.venue || !b.venue || a.venue !== b.venue || !a.when || !b.when) return false;
  if (!sameRecognizedMonth(a.when, b.when)) return false;
  if (a.hip && b.hip && a.hip !== b.hip) return false;
  return true;
}

function saleCodeOnly(value: string | null) {
  return !!value && /^[A-Z]{2,5}(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|SEPT|OCT|NOV|DEC)'?\d{0,4}$/i.test(value.trim());
}

function rowText(row: Omit<AuctionSaleRow, "text">) {
  return [row.name, row.hip ? `Hip ${row.hip}` : null, row.date, row.price ?? row.status].filter(Boolean).join(" · ");
}

function rowFromCatalog(value: unknown): AuctionSaleRow | null {
  const sale = parseCatalogSale(value);
  if (!sale) {
    const line = formatCatalogSale(value);
    if (!line) return null;
    const hip = line.match(/\bhip\s*#?\s*([A-Za-z0-9-]+)/i)?.[1] ?? null;
    return { name: line, date: null, hip, price: null, status: null, text: line };
  }
  const price = sale.price && !/^not shown$/i.test(sale.price) ? sale.price : null;
  const status = sale.price && /^not shown$/i.test(sale.price) ? "price not shown" : null;
  const row = { name: sale.sale, date: sale.date, hip: sale.hip, price, status };
  const textLine = rowText(row);
  return textLine ? { ...row, text: textLine } : null;
}

function rowFromSalesPq(value: unknown): AuctionSaleRow | null {
  const line = text(value);
  if (!line) return null;
  const price = line.match(/\$\s?[\d,.]+(?:\s?[kKmM])?/)?.[0]?.replace(/\s+/g, "") ?? null;
  const hip = line.match(/\bhip\s*#?\s*([A-Za-z0-9-]+)/i)?.[1] ?? null;
  const name = line.replace(/\$\s?[\d,.]+(?:\s?[kKmM])?/g, "").replace(/\bhip\s*#?\s*[A-Za-z0-9-]+/ig, "").replace(/\s+/g, " ").trim() || line;
  const row = { name, date: null, hip, price, status: price ? null : line };
  return { ...row, text: line };
}

/** One row per auction sale, merged across sales-pq, catalog, and comps. */
export function auctionSaleRows(history: unknown, comps?: unknown): AuctionSaleRow[] {
  const sales = formatSalesHistory(history);
  const rows: AuctionSaleRow[] = [];
  const push = (row: AuctionSaleRow | null) => {
    if (!row?.text) return;
    const existing = rows.findIndex((item) => sameDistinctSale(item, row));
    if (existing >= 0) {
      const prior = rows[existing]!;
      const priced = row.price ? row : prior.price ? prior : row;
      const other = priced === row ? prior : row;
      const merged = {
        name: other.name && !saleCodeOnly(other.name) ? other.name : (priced.name || other.name),
        date: other.date || priced.date,
        hip: other.hip || priced.hip,
        price: priced.price || other.price,
        status: priced.price || other.price ? null : (priced.status || other.status),
        text: "",
      };
      merged.text = rowText(merged) || prior.text;
      rows[existing] = merged;
      return;
    }
    rows.push(row);
  };
  if (sales?.catalogSale || sales?.catalogSales) push(rowFromCatalog(sales.catalogSale ?? sales.catalogSales));
  if (sales?.salesPq) {
    for (const part of sales.salesPq.split(/\s*;\s*/)) push(rowFromSalesPq(part));
  } else if (typeof history === "string") {
    push(rowFromCatalog(history) ?? rowFromSalesPq(history));
  }
  if (Array.isArray(comps)) {
    for (const comp of comps) {
      if (!comp || typeof comp !== "object") continue;
      const item = comp as { text?: unknown; priceUsd?: unknown; hip?: unknown; sale?: unknown; date?: unknown };
      const price = typeof item.priceUsd === "number" ? `$${Math.round(item.priceUsd).toLocaleString("en-US")}` : text(item.priceUsd);
      const row = {
        name: text(item.sale) ?? text(item.text),
        date: text(item.date),
        hip: text(item.hip),
        price,
        status: null,
        text: "",
      };
      row.text = rowText(row) || text(item.text) || "";
      push(row.text ? row : null);
    }
  }
  return rows;
}

export function salesHistoryTextFor(history: unknown): string | null {
  const rows = auctionSaleRows(history);
  if (rows.length) return rows.map((row) => row.text).join("; ");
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
  next.firstDamText = stripDamLabel(damRecord) ?? item.firstDamText ?? null;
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
