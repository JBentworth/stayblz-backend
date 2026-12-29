/**
 * Parses QuickBooks Desktop exports, Google Sheets pastes, and barn invoice spreadsheets.
 * CSV, TSV, IIF, and a first-sheet Excel grid are read here.
 */

export type QbClient = { externalId: string; name: string; email: string; phone: string; parentName: string | null };
export type QbHorse = { externalId: string; name: string; ownerName: string | null };
export type QbInvoice = {
  externalId: string;
  number: string;
  clientName: string;
  horseName: string | null;
  issuedOn: string | null;
  dueOn: string | null;
  totalCents: number;
  balanceCents: number;
  status?: "open" | "paid";
  memo?: string | null;
  periodStart?: string | null;
  periodEnd?: string | null;
};
export type QbItem = { externalId: string; name: string; rateCents: number | null };
export type QbPayment = { externalId: string; clientName: string; invoiceNumber: string | null; amountCents: number; paidOn: string | null };
export type QbSchedule = { externalId: string; name: string; dayOfMonth: number; amountCents: number; category: string };

/** Column index or header name → canonical field, used by the frontend column mapper. */
export type QbColumnMapping = Record<string, string>;

export type QbCanonicalField =
  | "invoiceNumber"
  | "clientName"
  | "horseName"
  | "issuedOn"
  | "dueOn"
  | "periodStart"
  | "periodEnd"
  | "amount"
  | "openBalance"
  | "status"
  | "memo"
  | "email"
  | "phone"
  | "itemName"
  | "rate"
  | "parentName";

export type QbPreview = {
  clients: QbClient[];
  horses: QbHorse[];
  invoices: QbInvoice[];
  items: QbItem[];
  payments: QbPayment[];
  schedules: QbSchedule[];
  duplicates: string[];
  ambiguous: string[];
  skipped: string[];
  headers?: string[];
  mapping?: Record<string, string>;
  delimiter?: "," | "\t";
};

type SheetRow = { cells: string[]; line: number };

const CANONICAL_FIELDS = new Set<string>([
  "invoiceNumber",
  "clientName",
  "horseName",
  "issuedOn",
  "dueOn",
  "periodStart",
  "periodEnd",
  "amount",
  "openBalance",
  "status",
  "memo",
  "email",
  "phone",
  "itemName",
  "rate",
  "parentName",
]);

const FIELD_ALIASES: Record<QbCanonicalField, string[]> = {
  invoiceNumber: ["invoicenumber", "invoiceno", "invoicenum", "invoice", "num", "number", "docnum"],
  clientName: ["owner", "ownername", "client", "clientname", "customer", "customername", "name"],
  horseName: ["horse", "horsename", "job"],
  issuedOn: ["invoicedate", "date", "txndate", "issued", "issuedon"],
  dueOn: ["duedate", "due"],
  periodStart: ["serviceperiodstart", "periodstart", "servicestart", "startdate"],
  periodEnd: ["serviceperiodend", "periodend", "serviceend", "enddate"],
  amount: ["amount", "total", "invoiceamount", "originalamount"],
  openBalance: ["openbalance", "balance", "amountdue", "outstanding"],
  status: ["status", "invoicestatus"],
  memo: ["memo", "notes", "note", "description"],
  email: ["email", "mainemail"],
  phone: ["phone", "mainphone"],
  itemName: ["item", "product"],
  rate: ["price", "rate", "salesprice"],
  parentName: ["parent", "subcustomer"],
};

const HEADER_TOKENS = new Set(Object.values(FIELD_ALIASES).flat().concat(["class", "tag", "payment", "received", "recurring", "schedule", "serviceperiod"]));

function emptyPreview(): QbPreview {
  return { clients: [], horses: [], invoices: [], items: [], payments: [], schedules: [], duplicates: [], ambiguous: [], skipped: [] };
}

function foldHeader(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

export function normalizeImportName(value: string) {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

function cents(value: string) {
  const n = Number(String(value).replace(/[$,]/g, ""));
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

function parseMoney(value: string | undefined) {
  const raw = (value ?? "").trim();
  if (!raw) return null;
  const n = Number(raw.replace(/[$,]/g, ""));
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

function excelSerialToIso(serial: number) {
  if (!Number.isFinite(serial) || serial < 20000 || serial > 80000) return null;
  const utc = Date.UTC(1899, 11, 30) + Math.round(serial) * 86_400_000;
  return new Date(utc).toISOString().slice(0, 10);
}

export function isoDay(value: string | null | undefined) {
  const raw = (value ?? "").trim();
  if (!raw) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const isoTime = raw.match(/^(\d{4}-\d{2}-\d{2})[T ]/);
  if (isoTime) return isoTime[1];
  const us = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (us) return `${us[3]}-${us[1].padStart(2, "0")}-${us[2].padStart(2, "0")}`;
  if (/^\d+(\.\d+)?$/.test(raw)) return excelSerialToIso(Number(raw));
  return null;
}

export function detectDelimiter(raw: string): "," | "\t" {
  const sample = raw.replace(/^\uFEFF/, "").split(/\r?\n/).filter((line) => line.trim()).slice(0, 12).join("\n");
  let tabs = 0;
  let commas = 0;
  let quoted = false;
  for (let i = 0; i < sample.length; i++) {
    const ch = sample[i];
    if (ch === '"') {
      quoted = !quoted;
      continue;
    }
    if (quoted) continue;
    if (ch === "\t") tabs += 1;
    if (ch === ",") commas += 1;
  }
  return tabs > 0 && tabs >= commas ? "\t" : ",";
}

/** RFC-4180 records, including quoted cells that contain the delimiter or a line break. */
export function parseDelimitedRecords(raw: string, delimiter: "," | "\t"): SheetRow[] {
  const text = raw.replace(/^\uFEFF/, "");
  const rows: SheetRow[] = [];
  let cells: string[] = [];
  let cur = "";
  let quoted = false;
  let line = 1;
  let rowStart = 1;
  const pushCell = () => {
    cells.push(cur.trim());
    cur = "";
  };
  const pushRow = () => {
    pushCell();
    if (cells.some((cell) => cell)) rows.push({ cells, line: rowStart });
    cells = [];
    rowStart = line;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          quoted = false;
        }
        continue;
      }
      if (ch === "\n") line += 1;
      if (ch === "\r") {
        if (text[i + 1] === "\n") i += 1;
        line += 1;
        cur += "\n";
        continue;
      }
      cur += ch;
      continue;
    }
    if (ch === '"') {
      quoted = true;
      continue;
    }
    if (ch === delimiter) {
      pushCell();
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      line += 1;
      pushRow();
      continue;
    }
    cur += ch;
  }
  if (quoted) {
    cells.push(cur.trim());
    if (cells.some((cell) => cell)) rows.push({ cells, line: rowStart });
    return rows;
  }
  if (cur || cells.length) pushRow();
  return rows;
}

function headerScore(cells: string[]) {
  return cells.reduce((score, cell) => score + (HEADER_TOKENS.has(foldHeader(cell)) ? 1 : 0), 0);
}

function findHeaderIndex(rows: SheetRow[]) {
  const limit = Math.min(rows.length, 25);
  for (let i = 0; i < limit; i++) {
    if (headerScore(rows[i].cells) >= 2) return i;
  }
  for (let i = 0; i < limit; i++) {
    const folded = rows[i].cells.map(foldHeader);
    if (folded.some((cell) => FIELD_ALIASES.invoiceNumber.includes(cell)) && headerScore(rows[i].cells) >= 1) return i;
  }
  return 0;
}

function headerIndex(header: string[], names: string[]) {
  const folded = header.map(foldHeader);
  for (const name of names) {
    const at = folded.indexOf(name);
    if (at >= 0) return at;
  }
  return -1;
}

function canonicalField(value: string): QbCanonicalField | null {
  const folded = foldHeader(value);
  if (CANONICAL_FIELDS.has(value)) return value as QbCanonicalField;
  if (folded === "invoicenumber" || folded === "invoiceno") return "invoiceNumber";
  if (folded === "clientname" || folded === "customer" || folded === "owner") return "clientName";
  if (folded === "horsename" || folded === "horse") return "horseName";
  if (folded === "issuedon" || folded === "invoicedate") return "issuedOn";
  if (folded === "dueon" || folded === "duedate") return "dueOn";
  if (folded === "openbalance" || folded === "balance") return "openBalance";
  for (const [field, aliases] of Object.entries(FIELD_ALIASES) as [QbCanonicalField, string[]][]) {
    if (aliases.includes(folded) || foldHeader(field) === folded) return field;
  }
  return null;
}

function detectColumns(header: string[]) {
  const columns: Partial<Record<QbCanonicalField, number>> = {};
  for (const field of Object.keys(FIELD_ALIASES) as QbCanonicalField[]) {
    const at = headerIndex(header, FIELD_ALIASES[field]);
    if (at >= 0) columns[field] = at;
  }
  if (columns.periodStart == null || columns.periodEnd == null) {
    const periodAt = headerIndex(header, ["serviceperiod", "period"]);
    if (periodAt >= 0 && columns.periodStart == null) columns.periodStart = periodAt;
  }
  return columns;
}

function applyMapping(header: string[], mapping: QbColumnMapping | undefined, columns: Partial<Record<QbCanonicalField, number>>) {
  if (!mapping) return columns;
  const next = { ...columns };
  const folded = header.map(foldHeader);
  for (const [key, rawField] of Object.entries(mapping)) {
    const field = canonicalField(String(rawField));
    if (!field) continue;
    let index = -1;
    if (/^\d+$/.test(key.trim())) index = Number(key.trim());
    else {
      index = header.findIndex((cell) => cell === key);
      if (index < 0) index = folded.indexOf(foldHeader(key));
    }
    if (index >= 0 && index < header.length) next[field] = index;
  }
  return next;
}

function appliedMapping(header: string[], columns: Partial<Record<QbCanonicalField, number>>) {
  const mapping: Record<string, string> = {};
  for (const [field, index] of Object.entries(columns) as [QbCanonicalField, number][]) {
    mapping[field] = header[index] || String(index);
  }
  return mapping;
}

function cell(cols: string[], index: number | undefined) {
  return index == null || index < 0 ? "" : (cols[index] ?? "").trim();
}

function paidStatus(value: string) {
  return /^(paid|closed|paid in full|complete)$/i.test(value.trim());
}

function rememberClient(preview: QbPreview, name: string, email = "", phone = "") {
  const key = normalizeImportName(name);
  if (!key) return;
  if (preview.clients.some((client) => normalizeImportName(client.name) === key)) return;
  preview.clients.push({ externalId: `cust:${key}`, name: name.trim(), email, phone, parentName: null });
}

function rememberHorse(preview: QbPreview, name: string, ownerName: string | null) {
  const key = normalizeImportName(name);
  if (!key) return;
  if (preview.horses.some((horse) => normalizeImportName(horse.name) === key)) return;
  preview.horses.push({ externalId: `horse:${key}`, name: name.trim(), ownerName });
}

function skip(preview: QbPreview, line: number, reason: string) {
  preview.skipped.push(`Row ${line}: ${reason}`);
}

function parseServicePeriod(value: string): { start: string | null; end: string | null } {
  const raw = value.trim();
  if (!raw) return { start: null, end: null };
  const parts = raw.split(/\s*(?:-|–|to)\s*/i);
  if (parts.length >= 2) return { start: isoDay(parts[0]), end: isoDay(parts[1]) };
  const day = isoDay(raw);
  return { start: day, end: day };
}

export function categoryForItem(name: string) {
  const folded = name.toLowerCase();
  if (/\bboard/.test(folded)) return "board";
  if (/\btrain/.test(folded)) return "training";
  if (/\bvet/.test(folded)) return "vet";
  if (/\bfarrier|shoe/.test(folded)) return "farrier";
  return "other";
}

function parseInvoiceRows(preview: QbPreview, rows: SheetRow[], columns: Partial<Record<QbCanonicalField, number>>, classAt: number, parentAt: number) {
  const seenNumbers = new Set<string>();
  for (const row of rows) {
    const cols = row.cells;
    const rawClient = columns.clientName != null ? cell(cols, columns.clientName) : (cols[0] || "");
    const number = columns.invoiceNumber != null ? cell(cols, columns.invoiceNumber) : (cols[1] || "");
    if (!rawClient && !number && cols.every((value) => !value)) continue;
    if (!rawClient) {
      skip(preview, row.line, "the owner or client name is missing.");
      continue;
    }
    if (!number) {
      skip(preview, row.line, "the invoice number is missing.");
      continue;
    }
    const numberKey = number.trim().toLowerCase();
    if (seenNumbers.has(numberKey)) {
      preview.duplicates.push(number);
      continue;
    }
    const amountRaw = cell(cols, columns.amount);
    const balanceRaw = cell(cols, columns.openBalance);
    const amount = parseMoney(amountRaw);
    const openBalance = parseMoney(balanceRaw);
    const statusRaw = cell(cols, columns.status);
    if (amountRaw && amount == null) {
      skip(preview, row.line, "the amount could not be read.");
      continue;
    }
    if (balanceRaw && openBalance == null) {
      skip(preview, row.line, "the open balance could not be read.");
      continue;
    }
    if (amount == null && openBalance == null && !paidStatus(statusRaw)) {
      skip(preview, row.line, "the amount or open balance is missing.");
      continue;
    }
    const totalCents = amount ?? openBalance ?? 0;
    let balanceCents = openBalance ?? amount ?? 0;
    const paid = paidStatus(statusRaw) || (openBalance === 0 && (amount != null || statusRaw !== ""));
    if (paid) balanceCents = 0;
    const clientName = rawClient.includes(":") ? rawClient.split(":")[0].trim() : rawClient;
    const horseFromClient = rawClient.includes(":") ? rawClient.split(":")[1].trim() : "";
    const horseName =
      cell(cols, columns.horseName) ||
      (parentAt >= 0 ? cols[parentAt] : "") ||
      (classAt >= 0 ? cols[classAt] : "") ||
      horseFromClient;
    const periodCell = columns.periodStart != null && columns.periodStart === columns.periodEnd ? cell(cols, columns.periodStart) : "";
    const period = periodCell ? parseServicePeriod(periodCell) : { start: isoDay(cell(cols, columns.periodStart)), end: isoDay(cell(cols, columns.periodEnd)) };
    seenNumbers.add(numberKey);
    rememberClient(preview, clientName);
    if (horseName) rememberHorse(preview, horseName, clientName);
    preview.invoices.push({
      externalId: `inv:${number}`,
      number,
      clientName,
      horseName: horseName || null,
      issuedOn: isoDay(cell(cols, columns.issuedOn)),
      dueOn: isoDay(cell(cols, columns.dueOn)),
      totalCents,
      balanceCents,
      status: paid || balanceCents === 0 ? "paid" : "open",
      memo: cell(cols, columns.memo) || null,
      periodStart: period.start,
      periodEnd: period.end,
    });
  }
}

function parseQuickbooksRows(records: SheetRow[], mapping: QbColumnMapping | undefined, delimiter?: "," | "\t"): QbPreview {
  const preview = emptyPreview();
  if (!records.length) return preview;
  const headerAt = findHeaderIndex(records);
  const header = records[headerAt].cells;
  const data = records.slice(headerAt + 1);
  const columns = applyMapping(header, mapping, detectColumns(header));
  preview.headers = header;
  preview.mapping = appliedMapping(header, columns);
  if (delimiter) preview.delimiter = delimiter;

  const nameAt = columns.clientName ?? -1;
  const emailAt = columns.email ?? -1;
  const phoneAt = columns.phone ?? -1;
  const parentAt = columns.parentName ?? headerIndex(header, ["parent", "job", "subcustomer"]);
  const classAt = headerIndex(header, ["class", "tag"]);
  const invoiceAt = columns.invoiceNumber ?? -1;
  const amountAt = columns.openBalance ?? columns.amount ?? -1;
  const dueAt = columns.dueOn ?? -1;
  const dateAt = columns.issuedOn ?? -1;
  const itemAt = columns.itemName ?? -1;
  const rateAt = columns.rate ?? -1;
  const looksLikeInvoice = invoiceAt >= 0 || header.some((value) => /invoice|aging/i.test(value)) || (columns.clientName != null && (columns.amount != null || columns.openBalance != null));
  const looksLikeItem = itemAt >= 0 || header.some((value) => /^item$/i.test(value));
  const looksLikePayment = header.some((value) => /payment|received/i.test(value));
  const looksLikeSchedule = header.some((value) => /recurring|memoriz|schedule/i.test(value));

  const seen = new Set<string>();
  if (looksLikeInvoice && !looksLikeSchedule && !looksLikeItem && !looksLikePayment) {
    parseInvoiceRows(preview, data, columns, classAt, parentAt);
    return preview;
  }

  for (const row of data) {
    const cols = row.cells;
    if (looksLikeSchedule) {
      const name = cols[itemAt >= 0 ? itemAt : nameAt >= 0 ? nameAt : 0] || "";
      const amount = cents(cols[amountAt >= 0 ? amountAt : rateAt >= 0 ? rateAt : cols.length - 1] || "");
      if (!name || amount <= 0) {
        skip(preview, row.line, "the recurring charge name or amount could not be read.");
        continue;
      }
      preview.schedules.push({
        externalId: `sched:${name.toLowerCase()}`,
        name,
        dayOfMonth: 1,
        amountCents: amount,
        category: categoryForItem(name),
      });
      continue;
    }
    if (looksLikeItem) {
      const name = cols[itemAt >= 0 ? itemAt : 0] || "";
      if (!name) {
        skip(preview, row.line, "the item name is missing.");
        continue;
      }
      preview.items.push({ externalId: `item:${name.toLowerCase()}`, name, rateCents: rateAt >= 0 ? cents(cols[rateAt] || "") : null });
      continue;
    }
    if (looksLikePayment) {
      const clientName = cols[nameAt >= 0 ? nameAt : 0] || "";
      const amount = cents(cols[amountAt >= 0 ? amountAt : cols.length - 1] || "");
      if (!clientName || amount <= 0) {
        skip(preview, row.line, "the payment client or amount could not be read.");
        continue;
      }
      preview.payments.push({
        externalId: `pay:${clientName.toLowerCase()}:${isoDay(dateAt >= 0 ? cols[dateAt] : "") || preview.payments.length}:${amount}`,
        clientName,
        invoiceNumber: invoiceAt >= 0 ? cols[invoiceAt] || null : null,
        amountCents: amount,
        paidOn: dateAt >= 0 ? isoDay(cols[dateAt]) : null,
      });
      continue;
    }
    const name = cols[nameAt >= 0 ? nameAt : 0] || "";
    if (!name) {
      skip(preview, row.line, "the client name is missing.");
      continue;
    }
    const parent = parentAt >= 0 ? cols[parentAt] || "" : "";
    const klass = classAt >= 0 ? cols[classAt] || "" : "";
    if (parent) {
      rememberHorse(preview, name, parent);
      rememberClient(preview, parent);
      continue;
    }
    if (klass && klass.toLowerCase() !== name.toLowerCase()) {
      rememberHorse(preview, klass, name);
    }
    const key = normalizeImportName(name);
    if (seen.has(key)) preview.duplicates.push(name);
    seen.add(key);
    preview.clients.push({
      externalId: `cust:${key}`,
      name,
      email: emailAt >= 0 ? cols[emailAt] || "" : "",
      phone: phoneAt >= 0 ? cols[phoneAt] || "" : "",
      parentName: null,
    });
  }
  void dueAt;
  return preview;
}

export function parseQuickbooksGrid(rows: string[][], mapping?: QbColumnMapping): QbPreview {
  return parseQuickbooksRows(
    rows.map((row, index) => ({ cells: row.map((cell) => String(cell ?? "").trim()), line: index + 1 })).filter((row) => row.cells.some((cell) => cell)),
    mapping,
  );
}

export function parseQuickbooksCsv(raw: string, mapping?: QbColumnMapping): QbPreview {
  const delimiter = detectDelimiter(raw);
  return parseQuickbooksRows(parseDelimitedRecords(raw, delimiter), mapping, delimiter);
}

function iifIndex(header: string[] | null, name: string, fallback: number) {
  if (!header) return fallback;
  const at = header.findIndex((col) => col.replace(/^!/, "").toUpperCase() === name);
  return at >= 0 ? at : fallback;
}

export function parseQuickbooksIif(raw: string) {
  const preview = emptyPreview();
  let trnsHeader: string[] | null = null;
  for (const line of raw.split(/\r?\n/)) {
    const cols = line.split("\t");
    if (cols[0] === "!TRNS") {
      trnsHeader = cols;
      continue;
    }
    if (cols[0] === "TRNS") {
      const type = (cols[iifIndex(trnsHeader, "TRNSTYPE", 2)] || "").trim().toUpperCase();
      const name = (cols[iifIndex(trnsHeader, "NAME", 5)] || "").trim();
      const amount = Math.abs(cents(cols[iifIndex(trnsHeader, "AMOUNT", 6)] || ""));
      const number = (cols[iifIndex(trnsHeader, "DOCNUM", 7)] || "").trim();
      const date = isoDay(cols[iifIndex(trnsHeader, "DATE", 3)] || "");
      const id = (cols[iifIndex(trnsHeader, "TRNSID", 1)] || number || `${type}:${preview.invoices.length + preview.payments.length}`).trim();
      if (type === "INVOICE") {
        if (!name || amount <= 0) {
          preview.skipped.push(`invoice:${id || "missing"}`);
          continue;
        }
        preview.invoices.push({
          externalId: `inv:${id}`,
          number: number || id,
          clientName: name.includes(":") ? name.split(":")[0] : name,
          horseName: name.includes(":") ? name.split(":")[1] : null,
          issuedOn: date,
          dueOn: date,
          totalCents: amount,
          balanceCents: amount,
        });
      } else if (type === "PAYMENT") {
        if (!name || amount <= 0) {
          preview.skipped.push(`payment:${id || "missing"}`);
          continue;
        }
        preview.payments.push({
          externalId: `pay:${id}`,
          clientName: name.includes(":") ? name.split(":")[0] : name,
          invoiceNumber: number || null,
          amountCents: amount,
          paidOn: date,
        });
      } else if (type) {
        preview.skipped.push(`trns:${type}:${id}`);
      }
      continue;
    }
    if (cols[0] === "SPL" || cols[0] === "!SPL" || cols[0] === "ENDTRNS" || cols[0] === "!ENDTRNS") continue;
    if (cols[0] === "CUST") {
      const name = (cols[1] || "").trim();
      if (!name) continue;
      if (name.includes(":")) {
        const [owner, horse] = name.split(":");
        preview.horses.push({ externalId: `horse:${horse.toLowerCase()}`, name: horse, ownerName: owner });
        preview.clients.push({ externalId: `cust:${owner.toLowerCase()}`, name: owner, email: cols[5] || "", phone: cols[4] || "", parentName: null });
      } else {
        preview.clients.push({ externalId: `cust:${name.toLowerCase()}`, name, email: cols[5] || "", phone: cols[4] || "", parentName: null });
      }
    }
    if (cols[0] === "INVITEM") {
      const name = (cols[1] || "").trim();
      if (!name) continue;
      preview.items.push({ externalId: `item:${name.toLowerCase()}`, name, rateCents: cols[6] ? cents(cols[6]) : null });
    }
  }
  return preview;
}

export function previewSummary(preview: QbPreview) {
  const outstanding = preview.invoices.reduce((sum, invoice) => sum + invoice.balanceCents, 0);
  const dollars = (outstanding / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
  const skipped = preview.skipped.length ? ` ${preview.skipped.length} unsupported rows were kept in the skipped list.` : "";
  const duplicates = preview.duplicates.length ? ` ${preview.duplicates.length} duplicate invoice numbers were left out of the open balance.` : "";
  return `I found ${preview.clients.length} clients, ${preview.horses.length} horses, ${dollars} outstanding across ${preview.invoices.length} invoices.${skipped}${duplicates}`;
}

export const STAYBLZ_INVOICE_TEMPLATE_CSV = [
  "Invoice #,Owner,Horse,Invoice Date,Due Date,Service Period Start,Service Period End,Amount,Open Balance,Status,Memo",
  "SB-1001,Ada Archer,Golden Gate,2026-11-01,2026-11-15,2026-11-01,2026-11-30,500.00,500.00,Open,November board",
].join("\n") + "\n";
