/**
 * Collections math. No database and no model. Aging, ranking, risk, and the reasons an
 * automatic reminder must not go out. Imported and held invoices are excluded unless the
 * barn turns that on. A paid invoice, or any recorded payment, stops the chase.
 */

export type CollectionInvoice = {
  id: string;
  stableId: string;
  number: string | null;
  clientId: string;
  clientName: string;
  status: string;
  totalCents: number;
  paidCents: number;
  dueOn: string | null;
  /** Parallel billing work sets this to "imported". Missing means a normal invoice. */
  source: string | null;
  /** Parallel billing work sets this when the owner is holding the invoice. */
  held: boolean;
  payPath: string | null;
};

export type RecordedPayment = { invoiceId: string; amountCents: number; status: string };

export type AutopilotSettings = {
  enabled: boolean;
  includeImported: boolean;
  includeHeld: boolean;
  cadenceDays: number[];
  quietStartHour: number;
  quietEndHour: number;
  emailOptIn: boolean;
  emailOptInBy: string | null;
  emailOptInAt: string | null;
  emailOptInReady: boolean;
};

export const DEFAULT_CADENCE = [-3, 0, 7, 14, 30];

export const DEFAULT_SETTINGS: AutopilotSettings = {
  enabled: false,
  includeImported: false,
  includeHeld: false,
  cadenceDays: DEFAULT_CADENCE,
  quietStartHour: 20,
  quietEndHour: 8,
  emailOptIn: false,
  emailOptInBy: null,
  emailOptInAt: null,
  emailOptInReady: false,
};

export type AgingBucket = "current" | "d1_30" | "d31_60" | "d61_90" | "d90";

export type RiskLevel = "on_time" | "slow" | "at_risk";

export function money(cents: number) {
  return (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
}

export function balanceCents(invoice: CollectionInvoice) {
  return Math.max(0, Math.round(invoice.totalCents) - Math.round(invoice.paidCents));
}

export function daysOverdue(dueOn: string | null, today: string) {
  if (!dueOn) return 0;
  const due = Date.parse(`${dueOn.slice(0, 10)}T00:00:00Z`);
  const now = Date.parse(`${today.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(due) || !Number.isFinite(now)) return 0;
  return Math.round((now - due) / 86_400_000);
}

export function bucketOf(days: number): AgingBucket {
  if (days <= 0) return "current";
  if (days <= 30) return "d1_30";
  if (days <= 60) return "d31_60";
  if (days <= 90) return "d61_90";
  return "d90";
}

export function openBalance(invoice: CollectionInvoice) {
  return invoice.status === "open" && balanceCents(invoice) > 0;
}

export function aging(invoices: CollectionInvoice[], today: string) {
  const buckets: Record<AgingBucket, number> = { current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90: 0 };
  let outstanding = 0;
  const clients = new Set<string>();
  for (const invoice of invoices) {
    if (!openBalance(invoice)) continue;
    const due = balanceCents(invoice);
    outstanding += due;
    buckets[bucketOf(daysOverdue(invoice.dueOn, today))] += due;
    clients.add(invoice.clientId);
  }
  return { outstanding, invoiceCount: invoices.filter(openBalance).length, clients: clients.size, buckets };
}

export function trendLabel(outstanding: number, priorOutstanding: number | null) {
  if (priorOutstanding == null) return "No earlier week to compare";
  const delta = outstanding - priorOutstanding;
  if (delta === 0) return "Same as last week";
  const words = money(Math.abs(delta));
  return delta > 0 ? `Up ${words} from last week` : `Down ${words} from last week`;
}

export function scopedToStable<T extends { stableId: string }>(viewerStableId: string, rows: T[]) {
  return rows.filter((row) => row.stableId === viewerStableId);
}

/** Why autopilot must not send. Null means this invoice is eligible. */
export function autopilotStop(
  invoice: CollectionInvoice,
  payments: RecordedPayment[],
  settings: AutopilotSettings,
): string | null {
  if (invoice.status === "paid" || balanceCents(invoice) <= 0) return "paid";
  if (payments.some((payment) => payment.invoiceId === invoice.id && payment.amountCents > 0 && payment.status === "succeeded")) {
    return "payment_recorded";
  }
  if (invoice.status !== "open") return "not_open";
  if (invoice.source === "imported" && !settings.includeImported) return "imported";
  if (invoice.held && !settings.includeHeld) return "held";
  if (!settings.enabled) return "autopilot_off";
  return null;
}

/** Quiet hours wrap past midnight when the start hour is later than the end hour. */
export function inQuietHours(hour: number, start: number, end: number) {
  if (start === end) return false;
  if (start < end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

export function cadenceHits(dueOn: string | null, today: string, cadence: number[]) {
  if (!dueOn) return false;
  return cadence.includes(daysOverdue(dueOn, today));
}

export type ClientHistory = { clientId: string; latePaid: number; onTimePaid: number };

export function riskOf(openDays: number[], history: ClientHistory | undefined): { level: RiskLevel; reason: string } {
  const worst = openDays.length ? Math.max(...openDays) : 0;
  const late = history?.latePaid ?? 0;
  const onTime = history?.onTimePaid ?? 0;
  if (worst >= 31) return { level: "at_risk", reason: `A balance is ${worst} days past due.` };
  if (late >= 2 && late > onTime) return { level: "at_risk", reason: "Most recent payments arrived late." };
  if (worst >= 1) return { level: "slow", reason: worst === 1 ? "A balance is 1 day past due." : `A balance is ${worst} days past due.` };
  if (late > 0) return { level: "slow", reason: "A recent payment arrived after its due date." };
  return { level: "on_time", reason: "Open balances are not past due." };
}

export type ChaseRow = {
  clientId: string;
  clientName: string;
  stableId: string;
  balanceCents: number;
  days: number;
  score: number;
  risk: RiskLevel;
  reason: string;
  invoiceIds: string[];
  numbers: string[];
  imported: boolean;
  held: boolean;
};

export function rankClients(invoices: CollectionInvoice[], today: string, history: ClientHistory[]): ChaseRow[] {
  const hist = new Map(history.map((row) => [row.clientId, row]));
  const groups = new Map<string, CollectionInvoice[]>();
  for (const invoice of invoices) {
    if (!openBalance(invoice)) continue;
    const list = groups.get(invoice.clientId) ?? [];
    list.push(invoice);
    groups.set(invoice.clientId, list);
  }
  const rows: ChaseRow[] = [];
  for (const [clientId, list] of groups) {
    const days = list.map((invoice) => Math.max(0, daysOverdue(invoice.dueOn, today)));
    const worst = Math.max(0, ...days);
    const balance = list.reduce((sum, invoice) => sum + balanceCents(invoice), 0);
    const late = hist.get(clientId)?.latePaid ?? 0;
    const risk = riskOf(days, hist.get(clientId));
    rows.push({
      clientId,
      clientName: list[0]?.clientName || "Client",
      stableId: list[0]?.stableId ?? "",
      balanceCents: balance,
      days: worst,
      score: balance * (1 + worst / 15) * (1 + Math.min(late, 5) / 5),
      risk: risk.level,
      reason: risk.reason,
      invoiceIds: list.map((invoice) => invoice.id),
      numbers: list.map((invoice) => invoice.number || "Draft"),
      imported: list.every((invoice) => invoice.source === "imported"),
      held: list.every((invoice) => invoice.held),
    });
  }
  return rows.sort((a, b) => b.score - a.score || b.balanceCents - a.balanceCents || a.clientName.localeCompare(b.clientName));
}

export function summarySentence(outstanding: number, clients: number, attention: number) {
  const clientWord = clients === 1 ? "client" : "clients";
  const attentionWord = attention === 1 ? "needs" : "need";
  return `You're owed ${money(outstanding)} across ${clients} ${clientWord}; ${attention} ${attentionWord} attention`;
}

export type Tone = "friendly" | "firm" | "final";

const TONE_LINE: Record<Tone, string> = {
  friendly: "A quick note",
  firm: "This balance is still open",
  final: "Final notice",
};

export function draftFromFacts(input: {
  tone: Tone;
  clientName: string;
  invoices: { number: string; dueOn: string | null; balanceCents: number; payPath: string | null }[];
  /** Only when the owner already stored a late charge on the invoice. */
  lateFeeCents?: number | null;
}) {
  const lines = input.invoices.map((invoice) => {
    const due = invoice.dueOn ? `due ${invoice.dueOn.slice(0, 10)}` : "due on receipt";
    const link = invoice.payPath ? ` Pay: ${invoice.payPath}` : "";
    return `${invoice.number} · ${due} · ${money(invoice.balanceCents)}.${link}`;
  });
  const total = input.invoices.reduce((sum, invoice) => sum + invoice.balanceCents, 0);
  const fee = input.lateFeeCents && input.lateFeeCents > 0 ? ` A late charge of ${money(input.lateFeeCents)} is already on the invoice.` : "";
  const body = `${input.clientName} — ${TONE_LINE[input.tone]}.\n${money(total)} is still open.\n${lines.join("\n")}${fee}`;
  return {
    subject: `${money(total)} open`,
    body,
    channel: "email" as const,
    amounts: [money(total), ...input.invoices.map((invoice) => money(invoice.balanceCents)), ...(input.lateFeeCents ? [money(input.lateFeeCents)] : [])],
  };
}

export function denverToday(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Denver" }).format(now);
}

export function denverHour(now = new Date()) {
  const hour = new Intl.DateTimeFormat("en-US", { timeZone: "America/Denver", hour: "numeric", hourCycle: "h23" }).format(now);
  return Number(hour);
}

export function shouldAutopilotSend(
  invoice: CollectionInvoice,
  payments: RecordedPayment[],
  settings: AutopilotSettings,
  today: string,
  hour: number,
) {
  const stop = autopilotStop(invoice, payments, settings);
  if (stop) return { send: false, reason: stop };
  if (inQuietHours(hour, settings.quietStartHour, settings.quietEndHour)) return { send: false, reason: "quiet_hours" };
  if (!cadenceHits(invoice.dueOn, today, settings.cadenceDays)) return { send: false, reason: "not_on_cadence" };
  return { send: true, reason: null };
}
