/** Horse and owner P&L: billed work, purse earnings, and pass-through or bank costs. */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";

const PASS_THROUGH = new Set(["vet", "farrier", "transport", "race_fees", "jockey"]);
const BARN_WIDE = "Barn-wide / not tied to a horse";

export type PnlLine = {
  on: string;
  kind: "billed" | "purse" | "expense";
  horseId: string | null;
  horseName: string;
  ownerId: string | null;
  ownerName: string;
  description: string;
  amountCents: number;
};

type HorseRow = {
  id: string;
  name: string;
  billedCents: number;
  purseCents: number;
  incomeCents: number;
  expenseCents: number;
  netCents: number;
};

type OwnerRow = {
  id: string;
  name: string;
  paidCents: number;
  earnedCents: number;
  paidForItselfCents: number;
  incomeCents: number;
  expenseCents: number;
  netCents: number;
};

function day(value: unknown) {
  return String(value ?? "").slice(0, 10);
}

function horseLabel(horseId: string | null, horseName: string) {
  return horseId ? horseName || "Horse" : BARN_WIDE;
}

function horseBucket(map: Map<string, HorseRow>, horseId: string | null, horseName: string) {
  const id = horseId || "none";
  const row = map.get(id) ?? {
    id,
    name: horseLabel(horseId, horseName),
    billedCents: 0,
    purseCents: 0,
    incomeCents: 0,
    expenseCents: 0,
    netCents: 0,
  };
  if (horseId && horseName && (row.name === "Horse" || row.name === BARN_WIDE)) row.name = horseName;
  map.set(id, row);
  return row;
}

function ownerBucket(map: Map<string, OwnerRow>, ownerId: string | null, ownerName: string) {
  const id = ownerId || "none";
  const row = map.get(id) ?? {
    id,
    name: ownerName || "Owner",
    paidCents: 0,
    earnedCents: 0,
    paidForItselfCents: 0,
    incomeCents: 0,
    expenseCents: 0,
    netCents: 0,
  };
  map.set(id, row);
  return row;
}

function finishHorse(row: HorseRow) {
  row.incomeCents = row.billedCents + row.purseCents;
  row.netCents = row.incomeCents - row.expenseCents;
  return row;
}

function finishOwner(row: OwnerRow) {
  row.paidForItselfCents = row.earnedCents - row.paidCents;
  row.incomeCents = row.paidCents + row.earnedCents;
  row.netCents = row.paidForItselfCents;
  return row;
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
    ? await supabase
        .from("billing_invoice_lines")
        .select("invoice_id,amount_cents,horse_id,horse_name,service_on,description,category")
        .in("invoice_id", ids)
        .limit(5000)
    : { data: [], error: null };
  if (lines.error) throw lines.error;

  const clients = await supabase.from("billing_clients").select("id,name").eq("stable_id", stableId).limit(500);
  if (clients.error) throw clients.error;
  const clientNames = new Map((clients.data ?? []).map((row) => [String(row.id), String(row.name)]));
  const invoiceById = new Map(invoiceRows.map((row) => [String(row.id), row]));

  const horses = new Map<string, HorseRow>();
  const owners = new Map<string, OwnerRow>();
  const detail: PnlLine[] = [];
  let billedCents = 0;
  let purseCents = 0;
  let expenseCents = 0;

  for (const line of lines.data ?? []) {
    const invoice = invoiceById.get(String(line.invoice_id));
    if (!invoice) continue;
    const on = day(line.service_on) || day(invoice.issued_at) || day(invoice.created_at);
    if (!on || on < from || on > to) continue;
    const amount = Number(line.amount_cents) || 0;
    const horseId = line.horse_id ? String(line.horse_id) : null;
    const horseName = horseLabel(horseId, String(line.horse_name || ""));
    const ownerId = invoice.client_id ? String(invoice.client_id) : null;
    const ownerName = (ownerId && clientNames.get(ownerId)) || String((invoice.bill_to as { name?: string } | null)?.name || "Owner");
    billedCents += amount;
    const horse = horseBucket(horses, horseId, horseName);
    horse.billedCents += amount;
    const owner = ownerBucket(owners, ownerId, ownerName);
    owner.paidCents += amount;
    detail.push({
      on,
      kind: "billed",
      horseId,
      horseName,
      ownerId,
      ownerName,
      description: String(line.description || "Billed work"),
      amountCents: amount,
    });
  }

  const charges = await supabase
    .from("billing_charges")
    .select("horse_id,horse_name,client_id,category,description,amount_cents,cost_cents,service_on,status")
    .eq("stable_id", stableId)
    .limit(2000);
  if (charges.error && schemaMissing(charges.error)) {
    warnOnce("barn-horse-pnl-cost", "[horse-pnl] charge costs are not available.");
  } else if (charges.error && /cost_cents/i.test(String(charges.error.message ?? ""))) {
    const fallback = await supabase
      .from("billing_charges")
      .select("horse_id,horse_name,client_id,category,description,amount_cents,service_on,status")
      .eq("stable_id", stableId)
      .limit(2000);
    if (fallback.error) throw fallback.error;
    addChargeExpenses(fallback.data ?? [], from, to, horses, detail, (cents) => {
      expenseCents += cents;
    });
  } else if (charges.error) {
    throw charges.error;
  } else {
    addChargeExpenses(charges.data ?? [], from, to, horses, detail, (cents) => {
      expenseCents += cents;
    });
  }

  const purses = await supabase
    .from("barn_purse_starts")
    .select("horse_id,race_date,track,earnings_cents,splits")
    .eq("stable_id", stableId)
    .limit(1000);
  if (purses.error && schemaMissing(purses.error)) {
    warnOnce("barn-horse-pnl-purse", "[horse-pnl] purse ledger is not available.");
  } else if (purses.error) {
    throw purses.error;
  } else {
    const horseNames = await supabase.from("member_horses").select("id,inventory").eq("stable_id", stableId).limit(500);
    const names = new Map((horseNames.data ?? []).map((row) => [String(row.id), String((row.inventory as { horseName?: string } | null)?.horseName || "Horse")]));
    for (const row of purses.data ?? []) {
      const on = day(row.race_date);
      if (!on || on < from || on > to) continue;
      const earnings = Number(row.earnings_cents) || 0;
      if (earnings <= 0) continue;
      const horseId = row.horse_id ? String(row.horse_id) : null;
      const horseName = horseLabel(horseId, horseId ? names.get(horseId) || "Horse" : "");
      purseCents += earnings;
      horseBucket(horses, horseId, horseName).purseCents += earnings;
      detail.push({
        on,
        kind: "purse",
        horseId,
        horseName,
        ownerId: null,
        ownerName: "",
        description: `Purse${row.track ? ` at ${row.track}` : ""}`,
        amountCents: earnings,
      });
      const splits = Array.isArray(row.splits) ? row.splits : [];
      for (const split of splits) {
        const ownerId = split && typeof split === "object" && "clientId" in split ? String((split as { clientId?: string }).clientId || "") : "";
        if (!ownerId) continue;
        const earned = Number((split as { netCents?: number }).netCents) || 0;
        const ownerName = clientNames.get(ownerId) || String((split as { name?: string }).name || "Owner");
        ownerBucket(owners, ownerId, ownerName).earnedCents += earned;
        detail.push({
          on,
          kind: "purse",
          horseId,
          horseName,
          ownerId,
          ownerName,
          description: `Purse share${row.track ? ` at ${row.track}` : ""}`,
          amountCents: earned,
        });
      }
    }
  }

  const bank = await supabase
    .from("bank_transactions")
    .select("amount_cents,booked_on,horse_id,name,personal,excluded,pending,removed")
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
      const horseId = row.horse_id ? String(row.horse_id) : null;
      expenseCents += amount;
      horseBucket(horses, horseId, "").expenseCents += amount;
      detail.push({
        on,
        kind: "expense",
        horseId,
        horseName: horseLabel(horseId, ""),
        ownerId: null,
        ownerName: "",
        description: String(row.name || "Bank expense"),
        amountCents: amount,
      });
    }
  }

  const incomeCents = billedCents + purseCents;
  detail.sort((a, b) => b.on.localeCompare(a.on) || a.description.localeCompare(b.description));
  return {
    from,
    to,
    billedCents,
    purseCents,
    incomeCents,
    expenseCents,
    netCents: incomeCents - expenseCents,
    horses: [...horses.values()].map(finishHorse).sort((a, b) => b.incomeCents - a.incomeCents || a.name.localeCompare(b.name)),
    owners: [...owners.values()].map(finishOwner).sort((a, b) => b.paidCents - a.paidCents || a.name.localeCompare(b.name)),
    lines: detail,
  };
}

function addChargeExpenses(
  rows: Array<Record<string, unknown>>,
  from: string,
  to: string,
  horses: Map<string, HorseRow>,
  detail: PnlLine[],
  addExpense: (cents: number) => void,
) {
  for (const row of rows) {
    const on = day(row.service_on);
    if (!on || on < from || on > to) continue;
    const category = String(row.category || "");
    const cost = Number(row.cost_cents) || 0;
    const amount = Number(row.amount_cents) || 0;
    const expense = cost > 0 ? cost : PASS_THROUGH.has(category) && amount > 0 ? amount : 0;
    if (expense <= 0) continue;
    const horseId = row.horse_id ? String(row.horse_id) : null;
    const horseName = horseLabel(horseId, String(row.horse_name || ""));
    addExpense(expense);
    horseBucket(horses, horseId, horseName).expenseCents += expense;
    detail.push({
      on,
      kind: "expense",
      horseId,
      horseName,
      ownerId: row.client_id ? String(row.client_id) : null,
      ownerName: "",
      description: String(row.description || category || "Pass-through cost"),
      amountCents: expense,
    });
  }
}
