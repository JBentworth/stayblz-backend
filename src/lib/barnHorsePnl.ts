/** Horse and owner profit from billed invoice lines, plus tagged bank expenses when those rows exist. */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";

type MoneyRow = { id: string; name: string; incomeCents: number; expenseCents: number; netCents: number };

function day(value: unknown) {
  return String(value ?? "").slice(0, 10);
}

function add(map: Map<string, MoneyRow>, id: string, name: string, income: number, expense: number) {
  const row = map.get(id) ?? { id, name, incomeCents: 0, expenseCents: 0, netCents: 0 };
  row.incomeCents += income;
  row.expenseCents += expense;
  row.netCents = row.incomeCents - row.expenseCents;
  if (name && row.name === "Horse") row.name = name;
  map.set(id, row);
}

export async function horsePnl(stableId: string, from: string, to: string) {
  const invoices = await supabase
    .from("billing_invoices")
    .select("id,client_id,status,bill_to,issued_at,created_at")
    .eq("stable_id", stableId)
    .in("status", ["open", "paid", "uncollectible"])
    .limit(1000);
  if (invoices.error) throw invoices.error;
  const invoiceRows = invoices.data ?? [];
  const ids = invoiceRows.map((row) => String(row.id));
  const lines = ids.length
    ? await supabase.from("billing_invoice_lines").select("invoice_id,amount_cents,horse_id,horse_name,service_on").in("invoice_id", ids).limit(5000)
    : { data: [], error: null };
  if (lines.error) throw lines.error;

  const clients = await supabase.from("billing_clients").select("id,name").eq("stable_id", stableId).limit(500);
  if (clients.error) throw clients.error;
  const clientNames = new Map((clients.data ?? []).map((row) => [String(row.id), String(row.name)]));
  const invoiceById = new Map(invoiceRows.map((row) => [String(row.id), row]));

  const horses = new Map<string, MoneyRow>();
  const owners = new Map<string, MoneyRow>();
  let incomeCents = 0;
  for (const line of lines.data ?? []) {
    const invoice = invoiceById.get(String(line.invoice_id));
    if (!invoice) continue;
    const on = day(line.service_on) || day(invoice.issued_at) || day(invoice.created_at);
    if (!on || on < from || on > to) continue;
    const amount = Number(line.amount_cents) || 0;
    incomeCents += amount;
    const horseId = line.horse_id ? String(line.horse_id) : "none";
    add(horses, horseId, String(line.horse_name || "No horse"), amount, 0);
    const ownerId = invoice.client_id ? String(invoice.client_id) : "none";
    const ownerName = clientNames.get(ownerId) || String((invoice.bill_to as { name?: string } | null)?.name || "Owner");
    add(owners, ownerId, ownerName, amount, 0);
  }

  let expenseCents = 0;
  const bank = await supabase
    .from("bank_transactions")
    .select("amount_cents,booked_on,horse_id,personal,excluded,pending,removed")
    .eq("stable_id", stableId)
    .eq("removed", false)
    .limit(2000);
  if (bank.error && schemaMissing(bank.error)) {
    warnOnce("barn-horse-pnl-bank", "[horse-pnl] bank expenses are not available.");
  } else if (bank.error) {
    throw bank.error;
  } else {
    for (const row of bank.data ?? []) {
      if (row.pending || row.personal || row.excluded) continue;
      const on = day(row.booked_on);
      if (!on || on < from || on > to) continue;
      const amount = Number(row.amount_cents) || 0;
      if (amount <= 0) continue;
      expenseCents += amount;
      if (row.horse_id) add(horses, String(row.horse_id), "Horse", 0, amount);
    }
  }

  const sortMoney = (rows: MoneyRow[]) => rows.sort((a, b) => b.incomeCents - a.incomeCents || a.name.localeCompare(b.name));
  return {
    from,
    to,
    incomeCents,
    expenseCents,
    netCents: incomeCents - expenseCents,
    horses: sortMoney([...horses.values()]),
    owners: sortMoney([...owners.values()]),
  };
}
