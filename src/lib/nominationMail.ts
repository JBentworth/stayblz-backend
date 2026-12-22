/**
 * Mail a nomination after the owner has paid the nomination amount plus the $9 fee.
 * The cheque is created only once that charge has succeeded.
 */
import { NominationError, markMailedPayment, openHorse } from "./nominations";
import { utahToday } from "./appTime";
import { calendarDay, paymentBlock } from "./nominationSeason";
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
import { ChequeNotCreated, createPostgridCheque, type ChequeResult } from "./postgridCheque";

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
  updatedAt?: string;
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
  /** Published, verified deadline dates. Absent when the caller did not look them up. */
  deadlineDates?: string[];
  /** Due date of the open deadline that amountCents and payee came from. Null when none is open. */
  deadlineDue?: string | null;
  /** That deadline's id, so the right payment is marked once the check is mailed. */
  deadlineId?: string | null;
  /** Two or more open deadlines share deadlineDue, so none is chosen and amountCents is null. */
  deadlineClash?: boolean;
  raceDateStart?: string | null;
  raceDateEnd?: string | null;
  year?: number | null;
};

export type MailStore = {
  /** day is the Utah date that decides which deadline is open. Everything else is as it is now. Defaults to today. */
  context(viewer: string, horseId: string, raceId: string, day?: string): Promise<MailContext>;
  findOpen(horseId: string, raceId: string): Promise<MailRow | null>;
  insert(row: Omit<MailRow, "createdAt"> & { createdAt?: string }): Promise<MailRow>;
  save(row: MailRow): Promise<MailRow>;
  /** Saves the row only while the stored one is still as described. Null when it isn't, because another run moved it. */
  move(row: MailRow, from: MailFrom): Promise<MailRow | null>;
  get(id: string): Promise<MailRow | null>;
  findByCheque(postgridId: string): Promise<MailRow | null>;
  list(): Promise<MailRow[]>;
  form?(raceId: string): Promise<Buffer | null>;
  /** Records which deadline a mailing pays, before anything is charged. */
  noteDeadline?(accountId: string, mailingId: string, deadlineId: string): Promise<void>;
  /** The deadline recorded by noteDeadline, or null when none was. */
  deadlineOf?(row: MailRow): Promise<string | null>;
  /** Marks that deadline's payment as mailed. Safe to call again for the same mailing. */
  markPayment?(row: MailRow): Promise<void>;
};

/** What the stored row must still be. idleBefore: not saved since then, so whoever was working on it has stopped. */
export type MailFrom = { status: MailStatus; refundedAt?: null; postgridId?: ""; idleBefore?: string };

export type MailCharger = {
  start(input: { mailingId: string; nominationCents: number; mailingCents: number; feeCents: number; raceName: string; raceId: string }): Promise<{ checkoutUrl: string | null; clientSecret: string | null; providerRef: string }>;
  paid(providerRef: string): Promise<boolean>;
  /** When a paid checkout's payment succeeded, from Stripe. Null when Stripe doesn't say for certain. Throws when it can't be asked. */
  paidAt(providerRef: string): Promise<string | null>;
  /** Whether a checkout can still be paid. Throws when that can't be confirmed. */
  state(providerRef: string): Promise<"open" | "complete" | "expired">;
  /** Closes an open checkout so it can never be paid. Throws when it isn't closed. */
  expire(providerRef: string): Promise<void>;
  refund(input: { providerRef: string; amountCents: number; idempotencyKey: string }): Promise<void>;
};

export type ChequeSender = (input: Parameters<typeof createPostgridCheque>[0]) => Promise<ChequeResult>;

const OPEN: MailStatus[] = ["pending_payment", "paid", "mailing", "mailed", "in_transit", "delivered"];
/** PostGrid has the check in the mail. "mailing" is not enough: that check is created but not sent yet. */
const SENT: MailStatus[] = ["mailed", "in_transit", "delivered"];
/** Longer than creating a check or a refund can take, so a run that is still working is never taken for a stopped one. */
const IDLE_MS = 30 * 60_000;
/**
 * A check is tried again only this soon after its first try. How long PostGrid remembers an idempotency key isn't
 * known here, and a forgotten key would make a second check. So a later run never tries again; staff finish it.
 */
const RETRY_MS = 2 * 60_000;
/** account_events row that ties a mailing to its deadline. nomination_mailings has no deadline column. */
const MAIL_DEADLINE = "nomination.mail_deadline";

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

function mailGate(context: MailContext): ReturnType<typeof mailAvailability> {
  if (context.deadlineClash) return { available: false, reason: "This race has more than one payment due on the same day, so it can't be mailed from here." };
  return mailAvailability({ payee: context.payee, amountCents: context.amountCents });
}

export async function presentQuote(context: MailContext, open: MailRow | null) {
  const gate = mailGate(context);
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

type MailDetails = Pick<MailRow, "nominationCents" | "feeCents" | "totalCents" | "providerCostCents" | "payeeName" | "mailName" | "line1" | "line2" | "city" | "state" | "zip" | "address" | "horseName" | "raceName" | "ownerName">;

/** The mailing still has these details, and pays the same deadline. */
async function stillMatches(row: MailRow, details: Partial<MailDetails>, deadlineId: string | null) {
  if ((Object.keys(details) as (keyof MailDetails)[]).some((key) => row[key] !== details[key])) return false;
  return ((await store().deadlineOf?.(row)) ?? null) === deadlineId;
}

/** What a mailing paid on that Utah date would charge and send. Throws when the race is closed or can't be mailed. */
async function mailDetails(context: MailContext, today = utahToday()): Promise<MailDetails> {
  const dues = (context.deadlineDates ?? []).map((value) => String(value).slice(0, 10)).filter((day) => /^\d{4}-\d{2}-\d{2}$/.test(day)).sort();
  // The deadline the amount and payee came from. With none open, the last date says the deadline has passed.
  const open = context.deadlineDue ?? dues[dues.length - 1] ?? null;
  const block = paymentBlock(
    { race_date_start: context.raceDateStart, race_date_end: context.raceDateEnd, year: context.year },
    dues.map((due_on) => ({ due_on })),
    open,
    today,
  );
  if (block) throw new NominationError(409, block.message, block.code);
  const gate = mailGate(context);
  if (!gate.available || context.amountCents == null) {
    throw new NominationError(400, gate.available ? "The nomination amount isn't set." : gate.reason, "mail_unavailable");
  }
  const totals = mailTotals(context.amountCents, await extraLetterPages(context.formPdf));
  if (!totals) throw new NominationError(400, "The nomination amount isn't set.", "mail_unavailable");
  return {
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
  };
}

export async function startMail(viewer: string, horseId: string, raceId: string, acknowledgedFinalAt: unknown) {
  const context = await store().context(viewer, horseId, raceId);
  const details = await mailDetails(context);
  const acknowledged = finalAcknowledgement(acknowledgedFinalAt);
  if (!acknowledged) {
    throw new NominationError(400, "Confirm that this payment is final once the check is mailed.", "final_not_acknowledged");
  }
  let existing = await store().findOpen(horseId, raceId);
  if (existing) {
    if (existing.accountId !== viewer) throw new NominationError(404, "That nomination was not found.", "not_found");
    if (existing.status !== "pending_payment") {
      return { mailingId: existing.id, checkoutUrl: null, clientSecret: null, status: existing.status };
    }
    const checkout = existing.checkoutRef ? await charger().state(existing.checkoutRef) : null;
    // Already paid, or the payment is still clearing. The status page finishes it; a second charge is never opened.
    if (checkout === "complete") {
      return { mailingId: existing.id, checkoutUrl: null, clientSecret: null, status: existing.status };
    }
    const matches = await stillMatches(existing, details, context.deadlineId ?? null);
    if (checkout === "open" && matches) {
      return { mailingId: existing.id, checkoutUrl: existing.checkoutUrl || null, clientSecret: null, status: existing.status };
    }
    // Close the old checkout before opening another, so only one can ever be paid. If it can't be closed, this stops here.
    if (checkout === "open") await charger().expire(existing.checkoutRef);
    if (checkout || !matches) {
      // Nothing was paid on this mailing. Retiring it lets a new one, with its own Stripe and cheque keys, take its place.
      await store().move({ ...existing, status: "failed" }, { status: "pending_payment" });
      existing = null;
    }
  }
  const id = existing?.id ?? crypto.randomUUID();
  if (!existing && context.deadlineId) await store().noteDeadline?.(viewer, id, context.deadlineId);
  const row = existing ?? await store().insert({
    id,
    accountId: viewer,
    horseId,
    raceId,
    status: "pending_payment",
    ...details,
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
  // Only while unpaid: a second click that finishes late must not undo a payment the webhook has already recorded.
  await store().move(row, { status: "pending_payment" });
  return { mailingId: row.id, checkoutUrl: session.checkoutUrl, clientSecret: session.clientSecret, status: row.status };
}

/**
 * "failed" without a payment is a checkout that was closed unpaid (startMail) or whose bank payment failed
 * (applyCheckoutEvent), not a check that couldn't be mailed.
 * Every mailing that was paid has paidAt, saved before its check is attempted.
 */
function shownStatus(row: MailRow): MailStatus | "replaced" {
  return row.status === "failed" && !row.paidAt ? "replaced" : row.status;
}

export function presentStatus(row: MailRow) {
  const status = shownStatus(row);
  return {
    status,
    tracking: row.tracking || null,
    timeline: status === "replaced" ? [] : timelineFor(row.status, {
      paid: row.paidAt,
      mailed: row.mailedAt,
      delivered: row.deliveredAt,
      refunded: row.refundedAt,
    }),
    mailingId: row.id,
    acknowledgedFinalAt: row.acknowledgedFinalAt,
  };
}

async function latest(row: MailRow) {
  return (await store().get(row.id)) ?? row;
}

/** What went wrong, for the log. */
export function reasonOf(error: unknown) {
  return (error instanceof Error ? error.message : String((error as { code?: unknown } | null)?.code ?? "unknown error")).slice(0, 200);
}

/** No check id was saved, and the run that was making it has stopped. */
function checkUnknown(row: MailRow) {
  return row.status === "mailing" && !row.postgridId && !!row.updatedAt && Date.parse(row.updatedAt) < Date.now() - IDLE_MS;
}

/** Only for a mailing this run has just claimed (settleMail), so no earlier run has tried to make its check. */
async function sendCheque(row: MailRow, formPdf: Buffer | null) {
  const loadForm = store().form;
  const pdf = formPdf ?? (loadForm ? await loadForm(row.raceId) : null);
  const waits = [0, 250, 1000];
  const started = Date.now();
  let cheque: ChequeResult | null = null;
  let uncertain = false;
  let reason = "";
  for (const delay of waits) {
    if (Date.now() - started > RETRY_MS) break;
    if (delay) await pause(delay);
    try {
      cheque = await sender()({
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
      break;
    } catch (error) {
      // Tried again with the same key. One unknown try makes the whole outcome unknown, whatever the next ones say.
      if (!(error instanceof ChequeNotCreated)) uncertain = true;
      reason = reasonOf(error);
    }
  }
  if (!cheque && uncertain) {
    console.error("[nomination-mail] UNCERTAIN whether a check was made; not refunded, held for staff", row.id, reason);
    return row;
  }
  if (!cheque) {
    console.error("[nomination-mail] confirmed that no check was made; refunding", row.id, reason);
    return refundMail(row);
  }
  const status = nextMailStatus(row.status, statusFromPostgrid(cheque) ?? "mailing");
  const sent: MailRow = {
    ...row,
    status,
    postgridId: cheque.id,
    tracking: cheque.trackingNumber ?? row.tracking,
    mailedAt: SENT.includes(status) ? row.mailedAt ?? new Date().toISOString() : row.mailedAt,
  };
  // The check exists now, so a save that fails here never refunds. The log has the id staff need to finish it.
  try {
    return (await store().move(sent, { status: "mailing" })) ?? (await latest(row));
  } catch (error) {
    console.error("[nomination-mail] check made but not saved; not refunded, held for staff", row.id, cheque.id, reasonOf(error));
    throw error;
  }
}

/**
 * Returns everything the member paid. Only for a mailing whose check was not created. "paid" with refundedAt set means
 * a refund has begun: from then on this mailing can only be refunded, never mailed, even if the server stops here.
 */
async function refundMail(row: MailRow) {
  const begun = await store().move({ ...row, status: "paid", refundedAt: new Date().toISOString() }, { status: row.status, refundedAt: null, postgridId: "" });
  return begun ? finishRefund(begun) : latest(row);
}

async function finishRefund(row: MailRow) {
  const done: MailRow = { ...row };
  try {
    await charger().refund({
      providerRef: row.checkoutRef,
      amountCents: row.totalCents,
      idempotencyKey: `refund:${row.id}`,
    });
    done.status = "refunded";
    done.refundedAt = new Date().toISOString();
  } catch {
    done.status = "failed";
    done.refundedAt = null;
  }
  return (await store().move(done, { status: "paid" })) ?? latest(row);
}

/**
 * A checkout page can be paid after the race changed. Before the check is made, the race must still ask for the same
 * amount, payee, address, and deadline. Whether the deadline was open is judged by the Utah date Stripe was paid, not
 * by when this page was opened. A lookup that fails throws, so an outage never refunds anyone; the payment stays
 * "paid" and the next look tries again.
 */
async function canStillSend(row: MailRow, paidAt: string) {
  const paidOn = utahToday(new Date(paidAt));
  try {
    const context = await store().context(row.accountId, row.horseId, row.raceId, paidOn);
    const { nominationCents, payeeName, line1, line2, city, state, zip } = await mailDetails(context, paidOn);
    return await stillMatches(row, { nominationCents, payeeName, line1, line2, city, state, zip }, context.deadlineId ?? null);
  } catch (error) {
    if (error instanceof NominationError && error.status < 500) return false;
    throw error;
  }
}

/**
 * Takes a mailing as far as it can go now: payment, then one check or one refund. The status page and the Stripe
 * webhook both call this, often at the same moment. Each step is claimed with store().move, so only one run does it;
 * the other gets the mailing as it stands. A refund that stopped partway is taken over once it has been idle for
 * IDLE_MS. A check that did is not: nobody knows whether it was made, so it is neither sent again nor refunded.
 */
export async function settleMail(row: MailRow, formPdf: Buffer | null = null): Promise<MailRow> {
  if (row.status === "pending_payment" && row.checkoutRef) {
    if (!(await charger().paid(row.checkoutRef))) return row;
    row = (await store().move({ ...row, status: "paid" }, { status: "pending_payment" })) ?? (await latest(row));
  }
  if (row.status === "paid" && !row.paidAt) {
    let reason = "Stripe has no payment time that can be trusted";
    const paidAt = await charger().paidAt(row.checkoutRef).catch((error) => {
      reason = reasonOf(error);
      return null;
    });
    if (!paidAt) {
      // Without the payment time, the deadline can't be judged. Nothing is sent or refunded; the next look asks again.
      console.error("[nomination-mail] payment time not confirmed; mailing held", row.id, reason);
      return row;
    }
    row = (await store().move({ ...row, paidAt }, { status: "paid", refundedAt: null })) ?? (await latest(row));
  }
  if (row.status === "paid" && row.refundedAt) {
    const claimed = await store().move(row, { status: "paid", idleBefore: new Date(Date.now() - IDLE_MS).toISOString() });
    return claimed ? finishRefund(claimed) : latest(row);
  }
  if (row.status === "paid" && row.paidAt) {
    if (!(await canStillSend(row, row.paidAt))) return refundMail(row);
    const claimed = await store().move({ ...row, status: "mailing" }, { status: "paid", refundedAt: null });
    return claimed ? sendCheque(claimed, formPdf) : latest(row);
  }
  if (checkUnknown(row)) console.error("[nomination-mail] UNCERTAIN whether a check was made; held for staff", row.id);
  return row;
}

/** The Stripe events that finish a mailing. Every other event is accepted and ignored. */
const PAID_EVENTS = ["checkout.session.completed", "checkout.session.async_payment_succeeded"];
const UNPAID_EVENT = "checkout.session.async_payment_failed";

/**
 * A checked Stripe event about a checkout. It only says which mailing to look at: whether and when it was paid is asked
 * of Stripe again (settleMail), so a repeated, late, or out-of-order event is harmless. Throws while there is work
 * left, so the route answers 500 and Stripe sends the event again.
 */
export async function applyCheckoutEvent(type: string, checkout: { id?: unknown; payment_status?: unknown; metadata?: Record<string, unknown> | null }) {
  if (type !== UNPAID_EVENT && !PAID_EVENTS.includes(type)) return;
  const mailingId = checkout.metadata?.mailingId;
  if (!isUuid(mailingId)) return;
  const row = await store().get(mailingId);
  if (!row || row.checkoutRef !== checkout.id) {
    console.error("[nomination-mail] checkout event matches no mailing", mailingId);
    return;
  }
  const settled = await settleMail(row);
  await markSent(settled);
  if (settled.status === "pending_payment") {
    // A bank payment that failed can't be tried again on this checkout. Retired like an unpaid, replaced one.
    if (type === UNPAID_EVENT) await store().move({ ...settled, status: "failed" }, { status: "pending_payment" });
    // "completed" without a payment is a bank payment still clearing. Its own event follows.
    else if (checkout.payment_status === "paid") throw new Error("Stripe didn't confirm the payment, or STRIPE_SECRET_KEY can't be used");
    return;
  }
  // Asked again only while it may still be in progress. After that it waits for staff, and another event won't help.
  if (settled.status === "mailing" && !settled.postgridId && !checkUnknown(settled)) throw new Error("the check has no id yet");
  if (settled.status !== "paid") return;
  if (settled.refundedAt) throw new Error("the refund isn't finished yet");
  if (settled.paidAt) throw new Error("the mailing isn't finished yet");
  // Held without a payment time. When Stripe answers but has no time that can be trusted, asking again won't help.
  if (await charger().paidAt(settled.checkoutRef)) throw new Error("the payment time was only just confirmed");
}

async function markSent(row: MailRow) {
  if (SENT.includes(row.status)) await store().markPayment?.(row);
}

export async function mailStatus(viewer: string, mailingId: string) {
  if (!isUuid(mailingId)) throw new NominationError(404, "That mailing was not found.", "not_found");
  const row = await store().get(mailingId);
  if (!row || row.accountId !== viewer) throw new NominationError(404, "That mailing was not found.", "not_found");
  const settled = await settleMail(row);
  // The check is already sent, so a failed mark doesn't hide its status. The next look or webhook tries again.
  await markSent(settled).catch(() => console.error("[nomination-mail] payment mark not saved"));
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
  const saved = await store().save(row);
  // A failed mark answers 500, so PostGrid sends the event again.
  await markSent(saved);
  return saved;
}

export async function listMailings() {
  const rows = await store().list();
  return rows.map((row) => ({
    id: row.id,
    status: shownStatus(row),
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

/**
 * The secret Stripe signs nomination mail's events with, and what is wrong with STRIPE_NOMINATION_WEBHOOK_SECRET, if
 * anything. Never says the value. Outside production, the billing webhook's secret stands in when it is missing,
 * because `stripe listen` signs everything with one secret. In production each webhook has its own.
 */
export function mailWebhookSecret(env: NodeJS.ProcessEnv = process.env): { secret: string | null; problem: string | null } {
  const valid = (value: string) => /^whsec_[A-Za-z0-9]{10,}$/.test(value);
  const own = (env.STRIPE_NOMINATION_WEBHOOK_SECRET ?? "").trim();
  if (own) return valid(own) ? { secret: own, problem: null } : { secret: null, problem: "STRIPE_NOMINATION_WEBHOOK_SECRET isn't a Stripe webhook secret" };
  const shared = (env.STRIPE_WEBHOOK_SECRET ?? "").trim();
  const local = env.NODE_ENV !== "production" && !env.RENDER;
  return { secret: local && valid(shared) ? shared : null, problem: "STRIPE_NOMINATION_WEBHOOK_SECRET is missing" };
}

function siteOrigin() {
  const raw = (process.env.AUTH_SITE_URL ?? "").trim().replace(/\/$/, "");
  return /^https:\/\//.test(raw) ? raw : "https://stayblz-app.com";
}

/** A checkout's status from Stripe, after closing it when action is "/expire". Null when Stripe doesn't confirm one. */
async function checkoutStatus(providerRef: string, action: "" | "/expire" = "") {
  const key = (process.env.STRIPE_SECRET_KEY ?? "").trim();
  if (!key.startsWith("sk_test_") || !providerRef.startsWith("cs_")) return null;
  const response = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(providerRef)}${action}`, {
    method: action ? "POST" : "GET",
    headers: { Authorization: `Bearer ${key}` },
  }).catch(() => null);
  if (!response?.ok) return null;
  const json = (await response.json().catch(() => null)) as { status?: string } | null;
  return json?.status ?? null;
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
  async paidAt(providerRef) {
    const key = (process.env.STRIPE_SECRET_KEY ?? "").trim();
    if (!key.startsWith("sk_test_")) throw new NominationError(503, "STRIPE_SECRET_KEY is missing or can't be used for nomination mail.", "unavailable");
    if (!providerRef.startsWith("cs_")) return null;
    const query = new URLSearchParams({ "expand[]": "payment_intent.latest_charge" });
    const response = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(providerRef)}?${query}`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    if (!response.ok) throw new NominationError(503, `The payment time couldn't be checked (Stripe answered ${response.status}).`, "unavailable");
    const json = (await response.json()) as {
      payment_intent?: { latest_charge?: { created?: number; status?: string; paid?: boolean; captured?: boolean; payment_method_details?: { type?: string } | null } | null } | null;
    } | null;
    const charge = json?.payment_intent?.latest_charge;
    if (charge?.status !== "succeeded" || !charge.paid || !charge.captured) return null;
    // A card charge succeeds as it is created. A bank debit is created days before it succeeds, so its time isn't used.
    if (charge.payment_method_details?.type !== "card") return null;
    if (typeof charge.created !== "number" || !(charge.created > 0)) return null;
    return new Date(charge.created * 1000).toISOString();
  },
  async state(providerRef) {
    const status = await checkoutStatus(providerRef);
    if (status === "open" || status === "complete" || status === "expired") return status;
    throw new NominationError(503, "Your earlier payment page couldn't be checked, so no new payment was opened. Try again.", "unavailable");
  },
  async expire(providerRef) {
    // Stripe refuses this once the checkout is paid, so a payment made at the same moment is never replaced.
    if ((await checkoutStatus(providerRef, "/expire")) !== "expired") {
      throw new NominationError(503, "Your earlier payment page couldn't be closed, so no new payment was opened. Try again.", "unavailable");
    }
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
    updatedAt: record.updated_at ? String(record.updated_at) : undefined,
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
  async context(viewer, horseId, raceId, day) {
    if (!isUuid(horseId) || !isUuid(raceId)) throw new NominationError(404, "That nomination was not found.", "not_found");
    const opened = await openHorse(horseId, viewer);
    if (opened.level !== "edit") throw new NominationError(403, "You can look, not mail this nomination.", "nomination_access");
    const race = await supabase.from("nomination_races").select("id,name,status,payee_id,year,race_date_start,race_date_end").eq("id", raceId).maybeSingle();
    if (race.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
    if (!race.data || race.data.status !== "published") throw new NominationError(404, "That race was not found.", "not_found");
    const deadlines = await supabase.from("nomination_deadlines").select("id,amount_cents,due_on,verification,payee_id").eq("race_id", raceId).eq("status", "published").eq("verification", "verified");
    if (deadlines.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
    // Choose the next open deadline first. Its amount and payee follow, even when the amount is missing.
    const today = day ?? utahToday();
    const dueOn = (row: { due_on: unknown }) => calendarDay(row.due_on) ?? "";
    const openDeadlines = (deadlines.data ?? [])
      .filter((row) => dueOn(row) >= today)
      .sort((a, b) => dueOn(a).localeCompare(dueOn(b)));
    const next = openDeadlines[0];
    const clash = openDeadlines.length > 1 && dueOn(openDeadlines[0]) === dueOn(openDeadlines[1]);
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
      amountCents: !clash && typeof next?.amount_cents === "number" ? next.amount_cents : null,
      payee: payee.data,
      formPdf: null,
      deadlineDates: (deadlines.data ?? []).map((row) => (row.due_on ? String(row.due_on).slice(0, 10) : "")).filter(Boolean),
      deadlineDue: next ? dueOn(next) : null,
      deadlineId: next && !clash ? String(next.id) : null,
      deadlineClash: clash,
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
  async noteDeadline(accountId, mailingId, deadlineId) {
    const { error } = await supabase.from("account_events").insert({ account_id: accountId, actor_id: accountId, event: MAIL_DEADLINE, detail: { mailingId, deadlineId } });
    if (error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  },
  async deadlineOf(row) {
    const { data, error } = await supabase
      .from("account_events")
      .select("detail")
      .eq("account_id", row.accountId)
      .eq("event", MAIL_DEADLINE)
      .contains("detail", { mailingId: row.id })
      .limit(1);
    if (error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
    const deadlineId = (data?.[0]?.detail as { deadlineId?: unknown } | undefined)?.deadlineId;
    return isUuid(deadlineId) ? deadlineId : null;
  },
  async markPayment(row) {
    const deadlineId = await supabaseStore.deadlineOf?.(row);
    if (!deadlineId) return;
    await markMailedPayment({ horseId: row.horseId, raceId: row.raceId, deadlineId, accountId: row.accountId, mailedAt: row.mailedAt });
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
  async move(row, from) {
    let query = supabase.from("nomination_mailings").update({ ...rowTo(row), updated_at: new Date().toISOString() }).eq("id", row.id).eq("status", from.status);
    if (from.refundedAt === null) query = query.is("refunded_at", null);
    if (from.postgridId === "") query = query.eq("postgrid_id", "");
    if (from.idleBefore) query = query.lt("updated_at", from.idleBefore);
    const { data, error } = await query.select("*").maybeSingle();
    if (error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
    return data ? rowFrom(data) : null;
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
