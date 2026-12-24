/**
 * Parses QuickBooks Desktop exports and maps them to Barn Office rows.
 * CSV and IIF are read here. An Excel file should be saved as CSV first.
 */

export type QbClient = { externalId: string; name: string; email: string; phone: string; parentName: string | null };
export type QbHorse = { externalId: string; name: string; ownerName: string | null };
export type QbInvoice = { externalId: string; number: string; clientName: string; horseName: string | null; issuedOn: string | null; dueOn: string | null; totalCents: number; balanceCents: number };
export type QbItem = { externalId: string; name: string; rateCents: number | null };
export type QbPayment = { externalId: string; clientName: string; amountCents: number; paidOn: string | null };

export type QbPreview = {
  clients: QbClient[];
  horses: QbHorse[];
  invoices: QbInvoice[];
  items: QbItem[];
  payments: QbPayment[];
  duplicates: string[];
  ambiguous: string[];
};

function cents(value: string) {
  const n = Number(String(value).replace(/[$,]/g, ""));
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

function splitCsv(line: string) {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      quoted = !quoted;
      continue;
    }
    if (ch === "," && !quoted) {
      out.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  out.push(cur.trim());
  return out;
}

function headerIndex(header: string[], names: string[]) {
  const folded = header.map((cell) => cell.toLowerCase().replace(/[^a-z0-9]+/g, ""));
  for (const name of names) {
    const at = folded.indexOf(name);
    if (at >= 0) return at;
  }
  return -1;
}

export function parseQuickbooksCsv(raw: string): QbPreview {
  const lines = raw.split(/\r?\n/).filter((line) => line.trim());
  const preview: QbPreview = { clients: [], horses: [], invoices: [], items: [], payments: [], duplicates: [], ambiguous: [] };
  if (!lines.length) return preview;
  const header = splitCsv(lines[0]);
  const nameAt = headerIndex(header, ["customer", "name", "client"]);
  const emailAt = headerIndex(header, ["email", "mainemail"]);
  const phoneAt = headerIndex(header, ["phone", "mainphone"]);
  const parentAt = headerIndex(header, ["parent", "job", "subcustomer"]);
  const invoiceAt = headerIndex(header, ["num", "invoiceno", "number"]);
  const amountAt = headerIndex(header, ["amount", "openbalance", "balance"]);
  const dueAt = headerIndex(header, ["duedate", "due"]);
  const dateAt = headerIndex(header, ["date", "txndate"]);
  const itemAt = headerIndex(header, ["item", "product"]);
  const rateAt = headerIndex(header, ["price", "rate", "salesprice"]);
  const looksLikeInvoice = invoiceAt >= 0 || header.some((cell) => /invoice|aging/i.test(cell));
  const looksLikeItem = itemAt >= 0 || header.some((cell) => /^item$/i.test(cell));

  const seen = new Set<string>();
  for (const line of lines.slice(1)) {
    const cols = splitCsv(line);
    if (looksLikeItem) {
      const name = cols[itemAt >= 0 ? itemAt : 0] || "";
      if (!name) continue;
      preview.items.push({ externalId: `item:${name.toLowerCase()}`, name, rateCents: rateAt >= 0 ? cents(cols[rateAt] || "") : null });
      continue;
    }
    if (looksLikeInvoice) {
      const clientName = cols[nameAt >= 0 ? nameAt : 0] || "";
      const number = cols[invoiceAt >= 0 ? invoiceAt : 1] || "";
      if (!clientName || !number) continue;
      const balance = cents(cols[amountAt >= 0 ? amountAt : cols.length - 1] || "");
      preview.invoices.push({
        externalId: `inv:${number}`,
        number,
        clientName,
        horseName: parentAt >= 0 ? cols[parentAt] || null : null,
        issuedOn: dateAt >= 0 ? cols[dateAt] || null : null,
        dueOn: dueAt >= 0 ? cols[dueAt] || null : null,
        totalCents: balance,
        balanceCents: balance,
      });
      continue;
    }
    const name = cols[nameAt >= 0 ? nameAt : 0] || "";
    if (!name) continue;
    const parent = parentAt >= 0 ? cols[parentAt] || "" : "";
    if (parent) {
      preview.horses.push({ externalId: `horse:${name.toLowerCase()}`, name, ownerName: parent });
      if (!preview.clients.some((client) => client.name.toLowerCase() === parent.toLowerCase())) {
        preview.clients.push({ externalId: `cust:${parent.toLowerCase()}`, name: parent, email: "", phone: "", parentName: null });
      }
      continue;
    }
    const key = name.toLowerCase();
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
  return preview;
}

export function parseQuickbooksIif(raw: string) {
  const preview: QbPreview = { clients: [], horses: [], invoices: [], items: [], payments: [], duplicates: [], ambiguous: [] };
  for (const line of raw.split(/\r?\n/)) {
    const cols = line.split("\t");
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
  }
  return preview;
}

export function previewSummary(preview: QbPreview) {
  const outstanding = preview.invoices.reduce((sum, invoice) => sum + invoice.balanceCents, 0);
  const dollars = (outstanding / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
  return `I found ${preview.clients.length} clients, ${preview.horses.length} horses, ${dollars} outstanding across ${preview.invoices.length} invoices.`;
}
