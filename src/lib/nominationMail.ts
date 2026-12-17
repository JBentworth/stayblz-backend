/**
 * Mail a nomination after the owner has paid the nomination amount plus the $9 fee.
 * The cheque is created only once that charge has succeeded.
 */
import { NominationError, openHorse } from "./nominations";
import { utahToday } from "./appTime";
import { paymentBlock } from "./nominationSeason";
import { accountStore } from "./accounts";
import { supabase } from "./supabase";
import { isUuid } from "../middleware/stable";
import {
  chequeIdempotencyKey,
  estimateDelivery,
  mailAvailability,
  finalAcknowledgement,
  extraLetterPages,
  mailTotals,
  nextMailStatus,
  quoteAmounts,
  statusFromPostgrid,
  timelineFor,
  type MailStatus,
  type PayeeAddress,
} from "./nominationMailMath";
import { createPostgridCheque, type ChequeResult } from "./postgridCheque";

export type MailRow = {
  id: string;
  accountId: string;
  horseId: string;
  raceId: string;
  status: MailStatus;
  nominationCents: number;
  feeCents: number;
  totalCents: number;
  providerCostCents: number | null;
  payeeName: string;
  mailName: string;
  line1: string;
  line2: string;
  city: string;
  state: string;
  zip: string;
  address: string;
  horseName: string;
  raceName: string;
  ownerName: string;
  idempotencyKey: string;
  /** Stripe Checkout session id. Used to confirm payment and to refund. Never a card. */
  checkoutRef: string;
  checkoutUrl: string;
  postgridId: string;
  tracking: string;
  paidAt: string | null;
  mailedAt: string | null;
  deliveredAt: string | null;
  refundedAt: string | null;
  acknowledgedFinalAt: string;
  createdAt: string;
};

export type MailContext = {
  horseId: string;
  raceId: string;
  horseName: string;
  raceName: string;
  ownerName: string;
  amountCents: number | null;
  payee: PayeeAddress | null;
  formPdf: Buffer | null;
  /** Verified deadline dates. Absent when the caller did not look them up. */
  deadlineDates?: string[];
  raceDateStart?: string | null;
  raceDateEnd?: string | null;
  year?: number | null;
};

export type MailStore = {
  context(viewer: string, horseId: string, raceId: string): Promise<MailContext>;
  findOpen(horseId: string, raceId: string): Promise<MailRow | null>;
  insert(row: Omit<MailRow, "createdAt"> & { createdAt?: string }): Promise<MailRow>;
  save(row: MailRow): Promise<MailRow>;
  get(id: string): Promise<MailRow | null>;
  findByCheque(postgridId: string): Promise<MailRow | null>;
  list(): Promise<MailRow[]>;
  form?(raceId: string): Promise<Buffer | null>;
};

export type MailCharger = {
  start(input: { mailingId: string; nominationCents: number; mailingCents: number; feeCents: number; raceName: string; raceId: string }): Promise<{ checkoutUrl: string | null; clientSecret: string | null; providerRef: string }>;
  paid(providerRef: string): Promise<boolean>;
  refund(input: { providerRef: string; amountCents: number; idempotencyKey: string }): Promise<void>;
};

export type ChequeSender = (input: Parameters<typeof createPostgridCheque>[0]) => Promise<ChequeResult>;

const OPEN: MailStatus[] = ["pending_payment", "paid", "mailing", "mailed", "in_transit", "delivered"];

let storeOverride: MailStore | null = null;
let chargerOverride: MailCharger | null = null;
let senderOverride: ChequeSender | null = null;
let waitOverride: ((ms: number) => Promise<void>) | null = null;

export function useNominationMail(next: { store?: MailStore | null; charger?: MailCharger | null; sender?: ChequeSender | null; wait?: ((ms: number) => Promise<void>) | null }) {
  if ("store" in next) storeOverride = next.store ?? null;
  if ("charger" in next) chargerOverride = next.charger ?? null;
  if ("sender" in next) senderOverride = next.sender ?? null;
  if ("wait" in next) waitOverride = next.wait ?? null;
}

function store() {
  return storeOverride ?? supabaseStore;
}

function charger() {
  return chargerOverride ?? stripeCheckout;
}

function sender(): ChequeSender {
  return senderOverride ?? ((input) => createPostgridCheque(input));
}

function pause(ms: number) {
  if (waitOverride) return waitOverride(ms);
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function dollars(cents: number) {
  return (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
}

export async function presentQuote(context: MailContext, open: MailRow | null) {
  const gate = mailAvailability({ payee: context.payee, amountCents: context.amountCents });
  const extra = await extraLetterPages(context.formPdf);
  const amounts = quoteAmounts(gate.available ? context.amountCents : null, extra);
  return {
    available: gate.available,
    ...(gate.available ? {} : { reason: gate.reason }),
    nominationAmount: amounts.nominationAmount,
    mailingCost: amounts.mailingCost,
    fee: amounts.fee,
    total: amounts.total,
    payee: gate.available ? gate.payee : null,
    mailTo: gate.available ? { name: gate.payee, address: gate.address } : null,
    estDelivery: gate.available ? estimateDelivery() : null,
    mailing: open ? { id: open.id, status: open.status } : null,
  };
}

export async function mailQuote(viewer: string, horseId: string, raceId: string) {
  const context = await store().context(viewer, horseId, raceId);
  const open = await store().findOpen(horseId, raceId);
  return await presentQuote(context, open && open.accountId === viewer ? open : null);
}

export async function startMail(viewer: string, horseId: string, raceId: string, acknowledgedFinalAt: unknown) {
  const context = await store().context(viewer, horseId, raceId);
  const today = utahToday();
  const dues = (context.deadlineDates ?? []).map((value) => String(value).slice(0, 10)).filter((day) => /^\d{4}-\d{2}-\d{2}$/.test(day)).sort();
  const open = dues.find((day) => day >= today) ?? dues[dues.length - 1] ?? null;
  const block = paymentBlock(
    { race_date_start: context.raceDateStart, race_date_end: context.raceDateEnd, year: context.year },
    dues.map((due_on) => ({ due_on })),
    open,
    today,
  );
  if (block) throw new NominationError(409, block.message, block.code);
  const gate = mailAvailability({ payee: context.payee, amountCents: context.amountCents });
  if (!gate.available || context.amountCents == null) {
    throw new NominationError(400, gate.available ? "The nomination amount isn't set." : gate.reason, "mail_unavailable");
  }
  const totals = mailTotals(context.amountCents, await extraLetterPages(context.formPdf));
  if (!totals) throw new NominationError(400, "The nomination amount isn't set.", "mail_unavailable");
  const acknowledged = finalAcknowledgement(acknowledgedFinalAt);
  if (!acknowledged) {
    throw new NominationError(400, "Confirm that this payment is final once the check is mailed.", "final_not_acknowledged");
  }
  const existing = await store().findOpen(horseId, raceId);
  if (existing) {
    if (existing.accountId !== viewer) throw new NominationError(404, "That nomination was not found.", "not_found");
    if (existing.status !== "pending_payment") {
      return { mailingId: existing.id, checkoutUrl: null, clientSecret: null, status: existing.status };
    }
    if (existing.checkoutUrl || existing.checkoutRef) {
      return { mailingId: existing.id, checkoutUrl: existing.checkoutUrl || null, clientSecret: null, status: existing.status };
    }
  }
  const id = existing?.id ?? crypto.randomUUID();
  const row = existing ?? await store().insert({
    id,
    accountId: viewer,
    horseId,
    raceId,
    status: "pending_payment",
    nominationCents: totals.nominationCents,
    feeCents: totals.feeCents,
    totalCents: totals.totalCents,
    providerCostCents: totals.providerCostCents,
    payeeName: gate.payee,
    mailName: gate.payee,
    line1: gate.line1,
    line2: gate.line2,
    city: gate.city,
    state: gate.state,
    zip: gate.zip,
    address: gate.address,
    horseName: context.horseName,
    raceName: context.raceName,
    ownerName: context.ownerName,
    idempotencyKey: chequeIdempotencyKey(id),
    checkoutRef: "",
    checkoutUrl: "",
    postgridId: "",
    tracking: "",
    paidAt: null,
    mailedAt: null,
    deliveredAt: null,
    refundedAt: null,
    acknowledgedFinalAt: acknowledged,
  });
  const session = await charger().start({
    mailingId: row.id,
    nominationCents: row.nominationCents,
    mailingCents: row.providerCostCents ?? 0,
    feeCents: row.feeCents,
    raceName: row.raceName,
    raceId: row.raceId,
  });
  row.checkoutRef = session.providerRef;
  row.checkoutUrl = session.checkoutUrl ?? "";
  await store().save(row);
  return { mailingId: row.id, checkoutUrl: session.checkoutUrl, clientSecret: session.clientSecret, status: row.status };
}

export function presentStatus(row: MailRow) {
  return {
    status: row.status,
    tracking: row.tracking || null,
    timeline: timelineFor(row.status, {
      paid: row.paidAt,
      mailed: row.mailedAt,
      delivered: row.deliveredAt,
      refunded: row.refundedAt,
    }),
    mailingId: row.id,
    acknowledgedFinalAt: row.acknowledgedFinalAt,
  };
}

async function sendCheque(row: MailRow, formPdf: Buffer | null) {
  const loadForm = store().form;
  const pdf = formPdf ?? (loadForm ? await loadForm(row.raceId) : null);
  const waits = [0, 250, 1000];
  let last: unknown;
  for (const delay of waits) {
    if (delay) await pause(delay);
    try {
      const cheque = await sender()({
        idempotencyKey: row.idempotencyKey,
        nominationCents: row.nominationCents,
        payee: row.payeeName,
        line1: row.line1,
        line2: row.line2,
        city: row.city,
        state: row.state,
        zip: row.zip,
        horseName: row.horseName,
        raceName: row.raceName,
        ownerName: row.ownerName,
        amountLabel: dollars(row.nominationCents),
        formPdf: pdf,
      });
      const mapped = statusFromPostgrid(cheque) ?? "mailing";
      row.status = nextMailStatus(row.status, mapped);
      row.postgridId = cheque.id;
      row.tracking = cheque.trackingNumber ?? row.tracking;
      if (row.status === "mailed" || row.status === "in_transit" || row.status === "delivered") {
        row.mailedAt = row.mailedAt ?? new Date().toISOString();
      }
      return store().save(row);
    } catch (error) {
      last = error;
    }
  }
  try {
    await charger().refund({
      providerRef: row.checkoutRef,
      amountCents: row.totalCents,
      idempotencyKey: `refund:${row.id}`,
    });
    row.status = "refunded";
    row.refundedAt = new Date().toISOString();
  } catch {
    row.status = "failed";
  }
  void last;
  return store().save(row);
}

export async function settleMail(row: MailRow, formPdf: Buffer | null = null) {
  if (row.status === "pending_payment" && row.checkoutRef) {
    const paid = await charger().paid(row.checkoutRef);
    if (!paid) return row;
    row.status = "paid";
    row.paidAt = row.paidAt ?? new Date().toISOString();
    await store().save(row);
  }
  if (row.status === "paid" || row.status === "mailing") {
    if (row.postgridId && row.status === "mailing") return row;
    row.status = "mailing";
    await store().save(row);
    return sendCheque(row, formPdf);
  }
  return row;
}

export async function mailStatus(viewer: string, mailingId: string) {
  if (!isUuid(mailingId)) throw new NominationError(404, "That mailing was not found.", "not_found");
  const row = await store().get(mailingId);
  if (!row || row.accountId !== viewer) throw new NominationError(404, "That mailing was not found.", "not_found");
  const settled = await settleMail(row);
  return presentStatus(settled);
}

export async function applyChequeUpdate(input: { id: string; status?: string | null; imbStatus?: string | null; trackingNumber?: string | null }) {
  const row = await store().findByCheque(input.id);
  if (!row) return null;
  const incoming = statusFromPostgrid(input);
  if (incoming) row.status = nextMailStatus(row.status, incoming);
  if (input.trackingNumber) row.tracking = input.trackingNumber;
  if (row.status === "mailed" || row.status === "in_transit" || row.status === "delivered") row.mailedAt = row.mailedAt ?? new Date().toISOString();
  if (row.status === "delivered") row.deliveredAt = row.deliveredAt ?? new Date().toISOString();
  return store().save(row);
}

export async function listMailings() {
  const rows = await store().list();
  return rows.map((row) => ({
    id: row.id,
    status: row.status,
    horseName: row.horseName,
    raceName: row.raceName,
    payeeName: row.payeeName,
    nominationCents: row.nominationCents,
    feeCents: row.feeCents,
    totalCents: row.totalCents,
    providerCostCents: row.providerCostCents,
    postgridId: row.postgridId || null,
    tracking: row.tracking || null,
    createdAt: row.createdAt,
    paidAt: row.paidAt,
    mailedAt: row.mailedAt,
  }));
}

function siteOrigin() {
  const raw = (process.env.AUTH_SITE_URL ?? "").trim().replace(/\/$/, "");
  return /^https:\/\//.test(raw) ? raw : "https://stayblz-app.com";
}

const stripeCheckout: MailCharger = {
  async start(input) {
    const key = (process.env.STRIPE_SECRET_KEY ?? "").trim();
    if (key.startsWith("sk_live_")) throw new NominationError(503, "Nomination mail is not taking live cards yet.", "unavailable");
    if (!key.startsWith("sk_test_")) throw new NominationError(503, "Nomination mail needs a Stripe test key.", "unavailable");
    const origin = siteOrigin();
    const body = new URLSearchParams();
    body.set("mode", "payment");
    body.set("success_url", `${origin}/nominations/mail/${input.mailingId}`);
    body.set("cancel_url", `${origin}/nominations/races/${input.raceId}`);
    body.set("line_items[0][quantity]", "1");
    body.set("line_items[0][price_data][currency]", "usd");
    body.set("line_items[0][price_data][unit_amount]", String(input.nominationCents));
    body.set("line_items[0][price_data][product_data][name]", `Nomination — ${input.raceName}`.slice(0, 120));
    body.set("line_items[1][quantity]", "1");
    body.set("line_items[1][price_data][currency]", "usd");
    body.set("line_items[1][price_data][unit_amount]", String(input.mailingCents));
    body.set("line_items[1][price_data][product_data][name]", "Mailing & postage");
    body.set("line_items[2][quantity]", "1");
    body.set("line_items[2][price_data][currency]", "usd");
    body.set("line_items[2][price_data][unit_amount]", String(input.feeCents));
    body.set("line_items[2][price_data][product_data][name]", "Stayblz mailing fee $9.00");
    body.set("metadata[mailingId]", input.mailingId);
    body.set("payment_intent_data[metadata][mailingId]", input.mailingId);
    const response = await fetch("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/x-www-form-urlencoded",
        "Idempotency-Key": `nomination-mail-checkout:${input.mailingId}`,
      },
      body,
    });
    const json = (await response.json().catch(() => null)) as { id?: string; url?: string; error?: { message?: string } } | null;
    if (!response.ok || !json?.url || !json.id) throw new NominationError(503, "The payment page couldn't be opened.", "unavailable");
    return { checkoutUrl: json.url, clientSecret: null, providerRef: json.id };
  },
  async paid(providerRef) {
    if (!providerRef.startsWith("cs_")) return false;
    const key = (process.env.STRIPE_SECRET_KEY ?? "").trim();
    if (!key.startsWith("sk_test_")) return false;
    const response = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(providerRef)}`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    const json = (await response.json().catch(() => null)) as { payment_status?: string } | null;
    return json?.payment_status === "paid";
  },
  async refund(input) {
    const key = (process.env.STRIPE_SECRET_KEY ?? "").trim();
    if (!key.startsWith("sk_test_") || !input.providerRef.startsWith("cs_")) {
      throw new NominationError(503, "The payment couldn't be refunded.", "unavailable");
    }
    const session = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(input.providerRef)}`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    const json = (await session.json().catch(() => null)) as { payment_intent?: string } | null;
    const intent = json?.payment_intent;
    if (!intent) throw new NominationError(503, "The payment couldn't be refunded.", "unavailable");
    const response = await fetch("https://api.stripe.com/v1/refunds", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/x-www-form-urlencoded",
        "Idempotency-Key": input.idempotencyKey,
      },
      body: new URLSearchParams({ payment_intent: intent, amount: String(input.amountCents) }),
    });
    if (!response.ok) throw new NominationError(503, "The payment couldn't be refunded.", "unavailable");
  },
};

function rowFrom(record: Record<string, unknown>): MailRow {
  return {
    id: String(record.id),
    accountId: String(record.account_id),
    horseId: String(record.horse_id),
    raceId: String(record.race_id),
    status: String(record.status) as MailStatus,
    nominationCents: Number(record.nomination_cents),
    feeCents: Number(record.fee_cents),
    totalCents: Number(record.total_cents),
    providerCostCents: record.provider_cost_cents == null ? null : Number(record.provider_cost_cents),
    payeeName: String(record.payee_name ?? ""),
    mailName: String(record.mail_name ?? ""),
    line1: String(record.mail_line1 ?? ""),
    line2: String(record.mail_line2 ?? ""),
    city: String(record.mail_city ?? ""),
    state: String(record.mail_state ?? ""),
    zip: String(record.mail_zip ?? ""),
    address: String(record.mail_address ?? ""),
    horseName: String(record.horse_name ?? ""),
    raceName: String(record.race_name ?? ""),
    ownerName: String(record.owner_name ?? ""),
    idempotencyKey: String(record.idempotency_key ?? ""),
    checkoutRef: String(record.checkout_ref ?? ""),
    checkoutUrl: String(record.checkout_url ?? ""),
    postgridId: String(record.postgrid_id ?? ""),
    tracking: String(record.tracking ?? ""),
    paidAt: (record.paid_at as string | null) ?? null,
    mailedAt: (record.mailed_at as string | null) ?? null,
    deliveredAt: (record.delivered_at as string | null) ?? null,
    refundedAt: (record.refunded_at as string | null) ?? null,
    acknowledgedFinalAt: String(record.acknowledged_final_at ?? ""),
    createdAt: String(record.created_at ?? new Date().toISOString()),
  };
}

function rowTo(row: MailRow) {
  return {
    id: row.id,
    account_id: row.accountId,
    horse_id: row.horseId,
    race_id: row.raceId,
    status: row.status,
    nomination_cents: row.nominationCents,
    fee_cents: row.feeCents,
    total_cents: row.totalCents,
    provider_cost_cents: row.providerCostCents,
    payee_name: row.payeeName,
    mail_name: row.mailName,
    mail_line1: row.line1,
    mail_line2: row.line2,
    mail_city: row.city,
    mail_state: row.state,
    mail_zip: row.zip,
    mail_address: row.address,
    horse_name: row.horseName,
    race_name: row.raceName,
    owner_name: row.ownerName,
    idempotency_key: row.idempotencyKey,
    checkout_ref: row.checkoutRef,
    checkout_url: row.checkoutUrl,
    postgrid_id: row.postgridId,
    tracking: row.tracking,
    paid_at: row.paidAt,
    mailed_at: row.mailedAt,
    delivered_at: row.deliveredAt,
    refunded_at: row.refundedAt,
    acknowledged_final_at: row.acknowledgedFinalAt,
  };
}

const supabaseStore: MailStore = {
  async context(viewer, horseId, raceId) {
    if (!isUuid(horseId) || !isUuid(raceId)) throw new NominationError(404, "That nomination was not found.", "not_found");
    const opened = await openHorse(horseId, viewer);
    if (opened.level !== "edit") throw new NominationError(403, "You can look, not mail this nomination.", "nomination_access");
    const race = await supabase.from("nomination_races").select("id,name,status,payee_id,year,race_date_start,race_date_end").eq("id", raceId).maybeSingle();
    if (race.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
    if (!race.data || race.data.status !== "published") throw new NominationError(404, "That race was not found.", "not_found");
    const deadlines = await supabase.from("nomination_deadlines").select("amount_cents,due_on,verification,payee_id").eq("race_id", raceId).eq("verification", "verified");
    if (deadlines.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
    const next = (deadlines.data ?? [])
      .filter((row) => typeof row.amount_cents === "number" && row.amount_cents > 0)
      .sort((a, b) => String(a.due_on ?? "").localeCompare(String(b.due_on ?? "")))[0];
    const payeeId = (next?.payee_id as string | null) || (race.data.payee_id as string | null);
    const payee = payeeId
      ? await supabase.from("nomination_payees").select("status,payable_to,name,address_line1,address_line2,city,state,zip").eq("id", payeeId).maybeSingle()
      : { data: null, error: null };
    if (payee.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
    const owner = await accountStore.load(opened.horse.owner_id as string).catch(() => null);
    return {
      horseId,
      raceId,
      horseName: String(opened.horse.name ?? ""),
      raceName: String(race.data.name ?? ""),
      ownerName: owner ? `${owner.first_name} ${owner.last_name}`.trim() : "",
      amountCents: typeof next?.amount_cents === "number" ? next.amount_cents : null,
      payee: payee.data,
      formPdf: null,
      deadlineDates: (deadlines.data ?? []).map((row) => (row.due_on ? String(row.due_on).slice(0, 10) : "")).filter(Boolean),
      raceDateStart: race.data.race_date_start ? String(race.data.race_date_start).slice(0, 10) : null,
      raceDateEnd: race.data.race_date_end ? String(race.data.race_date_end).slice(0, 10) : null,
      year: typeof race.data.year === "number" ? race.data.year : null,
    };
  },
  async form(raceId) {
    try {
      const doc = await supabase.from("nomination_documents").select("storage_path").eq("race_id", raceId).eq("kind", "nomination_form").not("verified_at", "is", null).limit(1);
      const path = doc.data?.[0]?.storage_path;
      if (!path) return null;
      const file = await supabase.storage.from("nomination-documents").download(String(path));
      if (!file.data) return null;
      return Buffer.from(await file.data.arrayBuffer());
    } catch {
      return null;
    }
  },
  async findOpen(horseId, raceId) {
    const { data, error } = await supabase.from("nomination_mailings").select("*").eq("horse_id", horseId).eq("race_id", raceId).in("status", OPEN).limit(1);
    if (error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
    return data?.[0] ? rowFrom(data[0]) : null;
  },
  async insert(row) {
    const { data, error } = await supabase.from("nomination_mailings").insert(rowTo({ ...row, createdAt: row.createdAt ?? new Date().toISOString() })).select("*").single();
    if (error || !data) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
    return rowFrom(data);
  },
  async save(row) {
    const { data, error } = await supabase.from("nomination_mailings").update({ ...rowTo(row), updated_at: new Date().toISOString() }).eq("id", row.id).select("*").single();
    if (error || !data) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
    return rowFrom(data);
  },
  async get(id) {
    const { data, error } = await supabase.from("nomination_mailings").select("*").eq("id", id).maybeSingle();
    if (error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
    return data ? rowFrom(data) : null;
  },
  async findByCheque(postgridId) {
    const { data, error } = await supabase.from("nomination_mailings").select("*").eq("postgrid_id", postgridId).maybeSingle();
    if (error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
    return data ? rowFrom(data) : null;
  },
  async list() {
    const { data, error } = await supabase.from("nomination_mailings").select("*").order("created_at", { ascending: false }).limit(200);
    if (error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
    return (data ?? []).map((row) => rowFrom(row));
  },
};
