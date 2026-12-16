/**
 * Mail a nomination check. The $9 Stayblz fee sits on top of the nomination and the postage,
 * so Stayblz keeps the whole $9. The payment is final once the check is mailed.
 * A refund happens only when mailing fails before anything is sent.
 * Tests replace the card charger and PostGrid. No key means those calls are not made.
 */
import { NominationError, openHorse } from "./nominations";
import { supabase } from "./supabase";
import { isUuid } from "../middleware/stable";

export const MAIL_FEE_DOLLARS = 9;
export const MAIL_FEE_CENTS = 900;
export const MAIL_TERMS_VERSION = "2026-12-16";
export const MAIL_TERMS =
  "This payment is final once the check is mailed. There are no refunds or chargebacks after the check is sent. If mailing fails before anything is sent, Stayblz refunds the charge.";

const CHECK_FALLBACK = "1.18";
const PAGE_FALLBACK = "0.21";

export type MailLine = { name: string; amountCents: number };

export type MailCharge = {
  mailingId: string;
  description: string;
  receipt: string;
  metadata: Record<string, string>;
  items: MailLine[];
};

export type MailCharger = {
  charge(input: MailCharge): Promise<{ id: string }>;
  refund(chargeId: string, reason: string): Promise<{ id: string }>;
};

export type ChequeSend = {
  amountCents: number;
  pages: number;
  memo: string;
  to: { name: string; line1: string; city: string; state: string; zip: string };
};

export type ChequeResult = { id: string; status: string; costCents: number | null; sent: boolean };

export type PostGridClient = {
  price?(pages: number): Promise<number | null>;
  send(input: ChequeSend): Promise<ChequeResult>;
};

let chargerOverride: MailCharger | null = null;
let postGridOverride: PostGridClient | null = null;

export function useNominationMailCharger(next: MailCharger | null) {
  if (process.env.NODE_ENV !== "test") return;
  chargerOverride = next;
}

export function usePostGrid(next: PostGridClient | null) {
  if (process.env.NODE_ENV !== "test") return;
  postGridOverride = next;
}

/** "1.18" → 118. Anything else uses the fallback. */
export function rateCents(raw: string | undefined, fallback: string) {
  const text = (raw ?? "").trim();
  const chosen = /^\d+(\.\d{1,2})?$/.test(text) ? text : fallback;
  const [whole, frac = ""] = chosen.split(".");
  return Number(whole) * 100 + Number((frac + "00").slice(0, 2));
}

export function checkRateCents() {
  return rateCents(process.env.POSTGRID_CHECK_RATE, CHECK_FALLBACK);
}

export function pageRateCents() {
  return rateCents(process.env.POSTGRID_PAGE_RATE, PAGE_FALLBACK);
}

function dollars(cents: number) {
  return cents / 100;
}

/** Postage is the check rate plus the page rate for each page after the first. PostGrid's own cost wins when it is present. */
export function mailingQuote(input: { nominationAmountCents: number; pages: number; postgridCostCents?: number | null }) {
  const pages = input.pages;
  const extra = Math.max(0, pages - 1);
  const mailingCostCents = input.postgridCostCents == null ? checkRateCents() + extra * pageRateCents() : input.postgridCostCents;
  const nominationAmountCents = input.nominationAmountCents;
  const totalCents = nominationAmountCents + mailingCostCents + MAIL_FEE_CENTS;
  return {
    nominationAmountCents,
    mailingCostCents,
    feeCents: MAIL_FEE_CENTS,
    totalCents,
    nominationAmount: dollars(nominationAmountCents),
    mailingCost: dollars(mailingCostCents),
    fee: MAIL_FEE_DOLLARS,
    total: dollars(totalCents),
  };
}

export function mailLines(quote: ReturnType<typeof mailingQuote>): MailLine[] {
  return [
    { name: "Nomination", amountCents: quote.nominationAmountCents },
    { name: "Check mailing", amountCents: quote.mailingCostCents },
    { name: "Stayblz fee", amountCents: quote.feeCents },
  ];
}

function pagesOf(value: unknown) {
  const pages = Number(value);
  if (!Number.isInteger(pages) || pages < 1 || pages > 50) {
    throw new NominationError(400, "Say how many pages are in the mailing.", "invalid");
  }
  return pages;
}

function acknowledgedAt(value: unknown) {
  if (typeof value !== "string" || !value.trim()) {
    throw new NominationError(400, "This payment is final once the check is mailed. Confirm that before it is sent.", "acknowledgement_required");
  }
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) {
    throw new NominationError(400, "This payment is final once the check is mailed. Confirm that before it is sent.", "acknowledgement_required");
  }
  return at.toISOString();
}

async function formFor(viewer: string, filledFormId: string) {
  if (!isUuid(filledFormId)) throw new NominationError(404, "That form was not found.", "not_found");
  const form = await supabase
    .from("nomination_filled_forms")
    .select("id,account_id,horse_id,race_id,deadline_id")
    .eq("id", filledFormId)
    .maybeSingle();
  if (form.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  if (!form.data) throw new NominationError(404, "That form was not found.", "not_found");
  const opened = await openHorse(String(form.data.horse_id), viewer);
  if (opened.level !== "edit") throw new NominationError(403, "You can look, not mail this nomination.", "nomination_access");
  const deadline = form.data.deadline_id
    ? await supabase.from("nomination_deadlines").select("amount_cents,label").eq("id", form.data.deadline_id).maybeSingle()
    : { data: null, error: null };
  if (deadline.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  const amount = deadline.data?.amount_cents == null ? null : Number(deadline.data.amount_cents);
  if (amount == null || !Number.isFinite(amount) || amount < 0) {
    throw new NominationError(400, "That nomination has no amount to mail.", "invalid");
  }
  const race = await supabase.from("nomination_races").select("payee_id,name").eq("id", form.data.race_id).maybeSingle();
  if (race.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  const payee = race.data?.payee_id
    ? await supabase.from("nomination_payees").select("name,payable_to,address_line1,city,state,zip").eq("id", race.data.payee_id).maybeSingle()
    : { data: null, error: null };
  if (payee.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  const to = payee.data;
  if (!to?.address_line1 || !to.city || !to.state || !to.zip) {
    throw new NominationError(400, "That nomination has no mailing address.", "invalid");
  }
  return {
    id: String(form.data.id),
    amountCents: amount,
    label: String(deadline.data?.label ?? race.data?.name ?? "Nomination"),
    to: {
      name: String(to.payable_to || to.name),
      line1: String(to.address_line1),
      city: String(to.city),
      state: String(to.state),
      zip: String(to.zip),
    },
  };
}

async function postageCents(pages: number) {
  const client = postGridOverride ?? livePostGrid();
  if (!client?.price) return null;
  try {
    return await client.price(pages);
  } catch {
    return null;
  }
}

export async function quoteMail(viewer: string, body: Record<string, unknown>) {
  const filledFormId = typeof body.filledFormId === "string" ? body.filledFormId : "";
  const form = await formFor(viewer, filledFormId);
  const pages = pagesOf(body.pages);
  const postgridCostCents = await postageCents(pages);
  const quote = mailingQuote({ nominationAmountCents: form.amountCents, pages, postgridCostCents });
  return {
    nominationAmount: quote.nominationAmount,
    mailingCost: quote.mailingCost,
    fee: quote.fee,
    total: quote.total,
  };
}

function livePostGrid(): PostGridClient | null {
  const key = (process.env.POSTGRID_API_KEY ?? "").trim();
  const bank = (process.env.POSTGRID_BANK_ACCOUNT ?? "").trim();
  const fromName = (process.env.POSTGRID_FROM_NAME ?? "").trim();
  const fromLine = (process.env.POSTGRID_FROM_ADDRESS ?? "").trim();
  const fromCity = (process.env.POSTGRID_FROM_CITY ?? "").trim();
  const fromState = (process.env.POSTGRID_FROM_STATE ?? "").trim();
  const fromZip = (process.env.POSTGRID_FROM_ZIP ?? "").trim();
  if (!key || !bank || !fromName || !fromLine || !fromCity || !fromState || !fromZip) return null;
  return {
    async send(input) {
      const res = await fetch("https://api.postgrid.com/print-mail/v1/cheques", {
        method: "POST",
        headers: { "x-api-key": key, "Content-Type": "application/json", "User-Agent": "StayblzNominations/1.0" },
        body: JSON.stringify({
          to: { companyName: input.to.name, addressLine1: input.to.line1, city: input.to.city, provinceOrState: input.to.state, postalOrZip: input.to.zip, country: "US" },
          from: { companyName: fromName, addressLine1: fromLine, city: fromCity, provinceOrState: fromState, postalOrZip: fromZip, country: "US" },
          bankAccount: bank,
          amount: input.amountCents / 100,
          memo: input.memo,
        }),
        signal: AbortSignal.timeout(20000),
      });
      const payload = (await res.json().catch(() => null)) as { id?: string; status?: string; price?: number; mailingCost?: number } | null;
      if (!res.ok || !payload?.id) return { id: "", status: "failed", costCents: null, sent: false };
      const raw = payload.price ?? payload.mailingCost;
      const costCents = typeof raw === "number" && Number.isFinite(raw) ? Math.round(raw * 100) : null;
      const status = String(payload.status ?? "");
      const sent = status !== "cancelled" && status !== "canceled";
      return { id: payload.id, status, costCents, sent };
    },
  };
}

export async function mailNomination(viewer: string, body: Record<string, unknown>) {
  const filledFormId = typeof body.filledFormId === "string" ? body.filledFormId : "";
  const when = acknowledgedAt(body.acknowledgedFinalAt);
  const form = await formFor(viewer, filledFormId);
  const pages = pagesOf(body.pages);
  const postgridCostCents = await postageCents(pages);
  const quote = mailingQuote({ nominationAmountCents: form.amountCents, pages, postgridCostCents });
  const charger = chargerOverride;
  const postgrid = postGridOverride ?? livePostGrid();
  if (!charger || !postgrid) throw new NominationError(503, "Check mailing is not connected.", "unavailable");

  const mailingId = crypto.randomUUID();
  const description = `Nomination check. ${MAIL_TERMS}`;
  let chargeId = "";
  try {
    const charged = await charger.charge({
      mailingId,
      description,
      receipt: description,
      metadata: {
        termsVersion: MAIL_TERMS_VERSION,
        termsText: MAIL_TERMS,
        acknowledgedFinalAt: when,
        mailingId,
      },
      items: mailLines(quote),
    });
    chargeId = charged.id;
  } catch {
    throw new NominationError(502, "The card was not charged, and nothing was mailed.", "charge_failed");
  }

  let cheque: ChequeResult;
  try {
    cheque = await postgrid.send({ amountCents: form.amountCents, pages, memo: form.label, to: form.to });
  } catch {
    cheque = { id: "", status: "failed", costCents: null, sent: false };
  }
  if (!cheque.sent) {
    let refundRef = "";
    try {
      refundRef = (await charger.refund(chargeId, "Mailing failed before the check was sent.")).id;
    } catch {
      refundRef = "";
    }
    await storeMailing({
      id: mailingId,
      filledFormId,
      accountId: viewer,
      status: "refunded",
      quote,
      pages,
      when,
      chargeId,
      refundRef,
      postgridRef: cheque.id,
    });
    throw new NominationError(502, "Mailing failed before the check was sent. The charge was refunded.", "mailing_failed");
  }

  await storeMailing({
    id: mailingId,
    filledFormId,
    accountId: viewer,
    status: "mailed",
    quote,
    pages,
    when,
    chargeId,
    refundRef: "",
    postgridRef: cheque.id,
  });
  return {
    mailing: {
      id: mailingId,
      status: "mailed",
      nominationAmount: quote.nominationAmount,
      mailingCost: quote.mailingCost,
      fee: quote.fee,
      total: quote.total,
      acknowledgedFinalAt: when,
      termsVersion: MAIL_TERMS_VERSION,
    },
  };
}

async function storeMailing(input: {
  id: string;
  filledFormId: string;
  accountId: string;
  status: "mailed" | "refunded";
  quote: ReturnType<typeof mailingQuote>;
  pages: number;
  when: string;
  chargeId: string;
  refundRef: string;
  postgridRef: string;
}) {
  const { error } = await supabase.from("nomination_mailings").insert({
    id: input.id,
    filled_form_id: input.filledFormId,
    account_id: input.accountId,
    status: input.status,
    nomination_amount_cents: input.quote.nominationAmountCents,
    mailing_cost_cents: input.quote.mailingCostCents,
    fee_cents: input.quote.feeCents,
    total_cents: input.quote.totalCents,
    pages: input.pages,
    acknowledged_final_at: input.when,
    terms_version: MAIL_TERMS_VERSION,
    terms_text: MAIL_TERMS,
    charge_ref: input.chargeId,
    refund_ref: input.refundRef,
    postgrid_ref: input.postgridRef,
  });
  if (error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
}
