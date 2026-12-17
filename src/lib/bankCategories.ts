/** Horse-business categories. Income and expense stay separate so a deposit is not filed as a cost. */
export const BANK_CATEGORIES = [
  { id: "purses", label: "Purses", kind: "income" },
  { id: "sales", label: "Sales", kind: "income" },
  { id: "boarding_income", label: "Boarding", kind: "income" },
  { id: "training_income", label: "Training", kind: "income" },
  { id: "stud_fees", label: "Stud fees", kind: "income" },
  { id: "client_payments", label: "Client payments", kind: "income" },
  { id: "feed", label: "Feed", kind: "expense" },
  { id: "vet", label: "Vet", kind: "expense" },
  { id: "farrier", label: "Farrier", kind: "expense" },
  { id: "training_expense", label: "Training", kind: "expense" },
  { id: "boarding_expense", label: "Boarding", kind: "expense" },
  { id: "transport", label: "Transport", kind: "expense" },
  { id: "entry_fees", label: "Entry and nomination fees", kind: "expense" },
  { id: "insurance", label: "Insurance", kind: "expense" },
  { id: "equipment", label: "Equipment", kind: "expense" },
  { id: "payroll", label: "Payroll", kind: "expense" },
  { id: "other_expense", label: "Other", kind: "expense" },
] as const;

export type BankCategoryId = (typeof BANK_CATEGORIES)[number]["id"];

const IDS = new Set<string>(BANK_CATEGORIES.map((row) => row.id));

export function isCategory(value: string): value is BankCategoryId {
  return IDS.has(value);
}

export function categoryKind(id: string) {
  return BANK_CATEGORIES.find((row) => row.id === id)?.kind ?? "expense";
}

/** Plaid's personal_finance_category, then a stable's "always categorize X as Y" rules. */
export function categorize(input: {
  primary: string;
  detailed: string;
  name: string;
  merchant: string;
  amountCents: number;
  rules: { match: string; category: string }[];
}) {
  const hay = `${input.merchant} ${input.name}`.toLowerCase();
  const rule = input.rules.find((row) => row.match.trim() && hay.includes(row.match.trim().toLowerCase()) && isCategory(row.category));
  if (rule) return rule.category;
  const detailed = input.detailed.toUpperCase();
  const primary = input.primary.toUpperCase();
  if (detailed.includes("VETERINARY") || detailed.includes("VET")) return "vet";
  if (primary.includes("TRANSPORT") || detailed.includes("TRANSPORT")) return "transport";
  if (primary.includes("INSURANCE") || detailed.includes("INSURANCE")) return "insurance";
  if (/\b(feed|hay|grain|oats)\b/.test(hay)) return "feed";
  if (/\bfarrier\b/.test(hay)) return "farrier";
  if (primary === "INCOME_WAGES" && input.amountCents > 0) return "payroll";
  if (primary.startsWith("INCOME") || primary === "TRANSFER_IN" || input.amountCents < 0) return "client_payments";
  if (primary === "GENERAL_MERCHANDISE") return "equipment";
  return "other_expense";
}

export type OpenInvoice = {
  id: string;
  number: string;
  balanceCents: number;
  dueOn: string;
  accountId: string | null;
};

const DAY = 86_400_000;

/** One open invoice whose balance matches a deposit, due within 14 days of the bank date. */
export function matchInvoice(
  txn: { amountCents: number; bookedOn: string; personal: boolean; excluded: boolean; pending: boolean; removed: boolean },
  invoices: OpenInvoice[],
) {
  if (txn.personal || txn.excluded || txn.pending || txn.removed || txn.amountCents >= 0) return null;
  const deposit = -txn.amountCents;
  const when = Date.parse(`${txn.bookedOn}T00:00:00Z`);
  if (!Number.isFinite(when)) return null;
  const hits = invoices.filter((invoice) => {
    if (invoice.balanceCents !== deposit) return false;
    const due = Date.parse(`${invoice.dueOn}T00:00:00Z`);
    return Number.isFinite(due) && Math.abs(due - when) <= 14 * DAY;
  });
  return hits.length === 1 ? hits[0] : null;
}

export type LedgerRow = {
  id: string;
  bookedOn: string;
  name: string;
  amountCents: number;
  category: string;
  horseId: string | null;
  horseName: string;
  personal: boolean;
  excluded: boolean;
  pending: boolean;
  removed: boolean;
  splits: { category: string; cents: number; horseId?: string | null }[];
};

function inRange(day: string, from: string, to: string) {
  return day >= from && day <= to;
}

function pieces(row: LedgerRow) {
  if (row.splits.length > 0) {
    const sign = row.amountCents < 0 ? -1 : 1;
    return row.splits.map((split) => ({
      cents: sign * Math.abs(split.cents),
      category: isCategory(split.category) ? split.category : row.category,
      horseId: split.horseId || row.horseId,
    }));
  }
  return [{ cents: row.amountCents, category: row.category, horseId: row.horseId }];
}

export function summarize(rows: LedgerRow[], from: string, to: string) {
  const months = new Map<string, { incomeCents: number; expenseCents: number }>();
  const expenses = new Map<string, number>();
  const horses = new Map<string, { name: string; incomeCents: number; expenseCents: number }>();
  let incomeCents = 0;
  let expenseCents = 0;
  for (const row of rows) {
    if (row.removed || row.pending || row.personal || row.excluded || !inRange(row.bookedOn, from, to)) continue;
    const month = row.bookedOn.slice(0, 7);
    const bucket = months.get(month) ?? { incomeCents: 0, expenseCents: 0 };
    for (const part of pieces(row)) {
      if (part.cents < 0) {
        incomeCents += -part.cents;
        bucket.incomeCents += -part.cents;
        if (part.horseId) {
          const horse = horses.get(part.horseId) ?? { name: row.horseName || "Horse", incomeCents: 0, expenseCents: 0 };
          horse.incomeCents += -part.cents;
          horses.set(part.horseId, horse);
        }
      } else if (part.cents > 0) {
        expenseCents += part.cents;
        bucket.expenseCents += part.cents;
        expenses.set(part.category, (expenses.get(part.category) ?? 0) + part.cents);
        if (part.horseId) {
          const horse = horses.get(part.horseId) ?? { name: row.horseName || "Horse", incomeCents: 0, expenseCents: 0 };
          horse.expenseCents += part.cents;
          horses.set(part.horseId, horse);
        }
      }
    }
    months.set(month, bucket);
  }
  return {
    incomeCents,
    expenseCents,
    netCents: incomeCents - expenseCents,
    months: [...months.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([month, value]) => ({ month, ...value, netCents: value.incomeCents - value.expenseCents })),
    expenses: [...expenses.entries()].sort((a, b) => b[1] - a[1]).map(([category, cents]) => ({ category, cents })),
    horses: [...horses.entries()].map(([id, value]) => ({ id, name: value.name, incomeCents: value.incomeCents, expenseCents: value.expenseCents, netCents: value.incomeCents - value.expenseCents })),
  };
}

function csvCell(value: string) {
  const safe = /^[=+\-@]/.test(value) ? `'${value}` : value;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function transactionsCsv(rows: { bookedOn: string; name: string; amountCents: number; category: string; horseName: string; personal: boolean; excluded: boolean }[]) {
  const lines = ["Date,Name,Amount,Category,Horse,Personal,Excluded"];
  for (const row of rows) {
    const dollars = (row.amountCents / 100).toFixed(2);
    lines.push([
      csvCell(row.bookedOn),
      csvCell(row.name),
      csvCell(dollars),
      csvCell(row.category),
      csvCell(row.horseName),
      row.personal ? "yes" : "no",
      row.excluded ? "yes" : "no",
    ].join(","));
  }
  return lines.join("\n") + "\n";
}
