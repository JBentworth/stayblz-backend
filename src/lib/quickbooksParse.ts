/**
 * Parses QuickBooks Desktop exports and maps them to Barn Office rows.
 * CSV, IIF, and a first-sheet Excel grid are read here.
 */

export type QbClient = { externalId: string; name: string; email: string; phone: string; parentName: string | null };
export type QbHorse = { externalId: string; name: string; ownerName: string | null };
export type QbInvoice = { externalId: string; number: string; clientName: string; horseName: string | null; issuedOn: string | null; dueOn: string | null; totalCents: number; balanceCents: number };
export type QbItem = { externalId: string; name: string; rateCents: number | null };
export type QbPayment = { externalId: string; clientName: string; invoiceNumber: string | null; amountCents: number; paidOn: string | null };
export type QbSchedule = { externalId: string; name: string; dayOfMonth: number; amountCents: number; category: string };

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
};

function emptyPreview(): QbPreview {
  return { clients: [], horses: [], invoices: [], items: [], payments: [], schedules: [], duplicates: [], ambiguous: [], skipped: [] };
}

function cents(value: string) {
  const n = Number(String(value).replace(/[$,]/g, ""));
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

export function isoDay(value: string | null | undefined) {
  const raw = (value ?? "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const us = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!us) return null;
  return `${us[3]}-${us[1].padStart(2, "0")}-${us[2].padStart(2, "0")}`;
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

export function categoryForItem(name: string) {
  const folded = name.toLowerCase();
  if (/\bboard/.test(folded)) return "board";
  if (/\btrain/.test(folded)) return "training";
  if (/\bvet/.test(folded)) return "vet";
  if (/\bfarrier|shoe/.test(folded)) return "farrier";
  return "other";
}

export function parseQuickbooksGrid(rows: string[][]): QbPreview {
  if (!rows.length) return emptyPreview();
  return parseQuickbooksCsv(rows.map((row) => row.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(",")).join("\n"));
}

export function parseQuickbooksCsv(raw: string): QbPreview {
  const lines = raw.split(/\r?\n/).filter((line) => line.trim());
  const preview = emptyPreview();
  if (!lines.length) return preview;
  const header = splitCsv(lines[0]);
  const nameAt = headerIndex(header, ["customer", "name", "client"]);
  const emailAt = headerIndex(header, ["email", "mainemail"]);
  const phoneAt = headerIndex(header, ["phone", "mainphone"]);
  const parentAt = headerIndex(header, ["parent", "job", "subcustomer"]);
  const classAt = headerIndex(header, ["class", "tag"]);
  const invoiceAt = headerIndex(header, ["num", "invoiceno", "number"]);
  const amountAt = headerIndex(header, ["amount", "openbalance", "balance"]);
  const dueAt = headerIndex(header, ["duedate", "due"]);
  const dateAt = headerIndex(header, ["date", "txndate", "paidon"]);
  const itemAt = headerIndex(header, ["item", "product"]);
  const rateAt = headerIndex(header, ["price", "rate", "salesprice"]);
  const looksLikeInvoice = invoiceAt >= 0 || header.some((cell) => /invoice|aging/i.test(cell));
  const looksLikeItem = itemAt >= 0 || header.some((cell) => /^item$/i.test(cell));
  const looksLikePayment = header.some((cell) => /payment|received/i.test(cell));
  const looksLikeSchedule = header.some((cell) => /recurring|memoriz|schedule/i.test(cell));

  const seen = new Set<string>();
  for (const line of lines.slice(1)) {
    const cols = splitCsv(line);
    if (looksLikeSchedule) {
      const name = cols[itemAt >= 0 ? itemAt : nameAt >= 0 ? nameAt : 0] || "";
      const amount = cents(cols[amountAt >= 0 ? amountAt : rateAt >= 0 ? rateAt : cols.length - 1] || "");
      if (!name || amount <= 0) continue;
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
      if (!name) continue;
      preview.items.push({ externalId: `item:${name.toLowerCase()}`, name, rateCents: rateAt >= 0 ? cents(cols[rateAt] || "") : null });
      continue;
    }
    if (looksLikePayment) {
      const clientName = cols[nameAt >= 0 ? nameAt : 0] || "";
      const amount = cents(cols[amountAt >= 0 ? amountAt : cols.length - 1] || "");
      if (!clientName || amount <= 0) continue;
      preview.payments.push({
        externalId: `pay:${clientName.toLowerCase()}:${isoDay(dateAt >= 0 ? cols[dateAt] : "") || preview.payments.length}:${amount}`,
        clientName,
        invoiceNumber: invoiceAt >= 0 ? cols[invoiceAt] || null : null,
        amountCents: amount,
        paidOn: dateAt >= 0 ? isoDay(cols[dateAt]) : null,
      });
      continue;
    }
    if (looksLikeInvoice) {
      const clientName = cols[nameAt >= 0 ? nameAt : 0] || "";
      const number = cols[invoiceAt >= 0 ? invoiceAt : 1] || "";
      if (!clientName || !number) continue;
      const balance = cents(cols[amountAt >= 0 ? amountAt : cols.length - 1] || "");
      const horseName = (parentAt >= 0 ? cols[parentAt] : "") || (classAt >= 0 ? cols[classAt] : "") || (clientName.includes(":") ? clientName.split(":")[1] : "");
      preview.invoices.push({
        externalId: `inv:${number}`,
        number,
        clientName: clientName.includes(":") ? clientName.split(":")[0] : clientName,
        horseName: horseName || null,
        issuedOn: dateAt >= 0 ? isoDay(cols[dateAt]) : null,
        dueOn: dueAt >= 0 ? isoDay(cols[dueAt]) : null,
        totalCents: balance,
        balanceCents: balance,
      });
      continue;
    }
    const name = cols[nameAt >= 0 ? nameAt : 0] || "";
    if (!name) continue;
    const parent = parentAt >= 0 ? cols[parentAt] || "" : "";
    const klass = classAt >= 0 ? cols[classAt] || "" : "";
    if (parent) {
      preview.horses.push({ externalId: `horse:${name.toLowerCase()}`, name, ownerName: parent });
      if (!preview.clients.some((client) => client.name.toLowerCase() === parent.toLowerCase())) {
        preview.clients.push({ externalId: `cust:${parent.toLowerCase()}`, name: parent, email: "", phone: "", parentName: null });
      }
      continue;
    }
    if (klass && klass.toLowerCase() !== name.toLowerCase()) {
      preview.horses.push({ externalId: `horse:${klass.toLowerCase()}`, name: klass, ownerName: name });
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
  return `I found ${preview.clients.length} clients, ${preview.horses.length} horses, ${dollars} outstanding across ${preview.invoices.length} invoices.${skipped}`;
}
