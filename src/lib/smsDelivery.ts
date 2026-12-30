/**
 * Sends one text from a barn's own number and records the Stayblz usage charge.
 * A missing number, an opt-out, or no card on file stops the send. Nothing is shared across barns.
 */
import { supabase } from "./supabase";
import { issuePayToken } from "./billing/payToken";
import { siteOrigin } from "./site";
import { HELP_REPLY, invoiceSmsText, normalizePhoneE164, normalizeUsPhoneE164, sendSms, smsAvailable, smsPriceCents } from "./sms";
import { requirePaidFeatureConsent } from "./paidFeatures";
import { hasActivePaymentMethod } from "./billing/engine";
import { clientHasBarnSmsConsent } from "./barnSmsConsent";
import { numberCampaignAssignment } from "./smsNumbers";
import { registrationAllowsSending } from "./barnSmsRegistration";

export class SmsError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

type NumberRow = { from_e164: string; messaging_profile_id: string | null; status: string };

export async function assignedNumber(stableId: string): Promise<NumberRow | null> {
  const { data, error } = await supabase
    .from("stable_sms_numbers")
    .select("from_e164,messaging_profile_id,status")
    .eq("stable_id", stableId)
    .maybeSingle();
  if (error || !data || data.status !== "active" || !data.from_e164) return null;
  return data as NumberRow;
}

export async function assignNumber(stableId: string, from: string, telnyxPhoneNumberId: string | null, messagingProfileId: string | null) {
  const phone = normalizePhoneE164(from);
  if (!phone) throw new SmsError(400, "bad_phone", "Enter the barn's texting number in international form.");
  const { data: taken } = await supabase.from("stable_sms_numbers").select("stable_id,status").eq("from_e164", phone).eq("status", "active").maybeSingle();
  if (taken && taken.stable_id !== stableId) throw new SmsError(409, "number_taken", "That texting number is already assigned to another barn.");
  const row = {
    stable_id: stableId,
    from_e164: phone,
    telnyx_phone_number_id: telnyxPhoneNumberId || null,
    messaging_profile_id: messagingProfileId || null,
    status: "active",
    updated_at: new Date().toISOString(),
  };
  const { error } = await supabase.from("stable_sms_numbers").upsert(row, { onConflict: "stable_id" });
  if (error) throw new SmsError(503, "sms_unavailable", "The texting number could not be saved.");
  return { from: phone };
}

async function optedOut(stableId: string, phone: string) {
  const { data } = await supabase.from("sms_opt_outs").select("opted_out").eq("stable_id", stableId).eq("phone_e164", phone).maybeSingle();
  return data?.opted_out === true;
}

/** Same active card or bank lookup that /billing/methods saves and GET /api/billing/overview returns. */
export async function requireSmsPaymentMethod(accountId: string) {
  const status = await hasActivePaymentMethod(accountId);
  if (!status.hasPaymentMethodOnFile) {
    throw new SmsError(402, "PAYMENT_METHOD_REQUIRED", "Add a card or bank account on file to send text messages.");
  }
}

export async function requireSmsReady(user: { id: string; role: string }, stableId: string) {
  await requireSmsPaymentMethod(user.id);
  // Consent stays required for every sender, including staff. The stored row must match the current Stayblz price.
  await requirePaidFeatureConsent({ id: user.id, role: "member" }, "sms", stableId);
}

export async function deliverText(input: {
  stableId: string;
  accountId: string;
  role?: string;
  clientId?: string | null;
  invoiceId?: string | null;
  to: string;
  text: string;
}) {
  if (!smsAvailable()) throw new SmsError(404, "sms_off", "Texting is off.");
  const number = await assignedNumber(input.stableId);
  if (!number) throw new SmsError(409, "SMS_NUMBER_REQUIRED", "No dedicated texting number is assigned to this barn yet.");
  const campaign = await numberCampaignAssignment(number.from_e164);
  if (!campaign.active) throw new SmsError(409, "campaign_pending", "This barn's texting number is pending carrier approval.");
  if (!(await registrationAllowsSending(input.stableId))) {
    throw new SmsError(409, "texting_not_live", "Barn texting is not active. A failed monthly payment or a cancellation stops sending.");
  }
  const to = normalizeUsPhoneE164(input.to);
  if (!to) throw new SmsError(400, "bad_phone", "That client needs a valid US phone number.");
  if (await optedOut(input.stableId, to)) throw new SmsError(409, "opted_out", "This client opted out of texts from this barn.");
  if (!(await clientHasBarnSmsConsent(input.stableId, to))) {
    throw new SmsError(409, "client_consent_required", "This client has not agreed to barn texts yet.");
  }
  // Payment method and the stored Stayblz Texting approval stay required. Staff use the same rule here.
  await requireSmsReady({ id: input.accountId, role: "member" }, input.stableId);
  const { data: stable } = await supabase.from("member_stables").select("name").eq("id", input.stableId).maybeSingle();
  const barn = stable?.name || "Your barn";
  const named = input.text.startsWith(`${barn}:`) ? input.text : `${barn}: ${input.text}`;
  const text = named.includes("Reply STOP") ? named : `${named} Reply STOP to opt out. Reply HELP for help.`;
  const sent = await sendSms({ to, from: number.from_e164, text, profileId: number.messaging_profile_id });
  if (!sent.sent) throw new SmsError(502, "sms_failed", "The text could not be sent.");
  const message = {
    stable_id: input.stableId,
    account_id: input.accountId,
    client_id: input.clientId || null,
    invoice_id: input.invoiceId || null,
    direction: "outbound",
    to_e164: to,
    from_e164: number.from_e164,
    body: text,
    provider: "telnyx",
    provider_message_id: sent.id,
    status: "queued",
    segment_count: sent.segments,
    billed_cents: sent.billedCents,
  };
  const { data, error } = await supabase.from("sms_messages").insert(message).select("id").single();
  if (error || !data) throw new SmsError(503, "sms_unavailable", "The text was sent but could not be recorded.");
  const billed = await supabase.from("sms_usage_charges").insert({
    stable_id: input.stableId,
    account_id: input.accountId,
    message_id: data.id,
    segment_count: sent.segments,
    billed_cents: sent.billedCents,
  });
  if (billed.error) throw new SmsError(503, "sms_unavailable", "The text was sent but the usage charge could not be recorded.");
  return { id: data.id as string, to, from: number.from_e164, segments: sent.segments, billedCents: sent.billedCents };
}

/** HELP replies are not billed to the barn. */
export async function replyHelp(stableId: string, to: string) {
  const number = await assignedNumber(stableId);
  const phone = normalizeUsPhoneE164(to);
  if (!number || !phone || !smsAvailable()) return;
  await sendSms({ to: phone, from: number.from_e164, text: HELP_REPLY, profileId: number.messaging_profile_id });
}

export async function smsUsage(stableId: string) {
  const number = await assignedNumber(stableId);
  const start = new Date();
  start.setUTCDate(1);
  start.setUTCHours(0, 0, 0, 0);
  const { data } = await supabase.from("sms_usage_charges").select("segment_count,billed_cents,created_at").eq("stable_id", stableId);
  const month = (data ?? []).filter((row) => String(row.created_at) >= start.toISOString());
  return {
    sms: smsAvailable(),
    from: number?.from_e164 ?? null,
    priceCentsPerSegment: smsPriceCents(),
    month: {
      messages: month.length,
      segments: month.reduce((sum, row) => sum + Number(row.segment_count || 0), 0),
      billedCents: month.reduce((sum, row) => sum + Number(row.billed_cents || 0), 0),
    },
  };
}

export async function clientThread(stableId: string, clientId: string) {
  const { data: client } = await supabase.from("billing_clients").select("id,phone").eq("id", clientId).eq("stable_id", stableId).maybeSingle();
  if (!client) return null;
  const phone = normalizePhoneE164(client.phone);
  const usage = await smsUsage(stableId);
  let optedOut = false;
  if (phone) {
    const { data } = await supabase.from("sms_opt_outs").select("opted_out").eq("stable_id", stableId).eq("phone_e164", phone).maybeSingle();
    optedOut = data?.opted_out === true;
  }
  const { data: messages } = await supabase
    .from("sms_messages")
    .select("id,direction,body,status,segment_count,billed_cents,created_at")
    .eq("stable_id", stableId)
    .eq("client_id", clientId)
    .order("created_at", { ascending: false })
    .limit(30);
  return { phone, optedOut, from: usage.from, priceCentsPerSegment: usage.priceCentsPerSegment, month: usage.month, messages: messages ?? [] };
}

export async function textClient(input: { stableId: string; accountId: string; role?: string; clientId: string; text: string; invoiceId?: string | null }) {
  const { data } = await supabase.from("billing_clients").select("phone").eq("id", input.clientId).eq("stable_id", input.stableId).maybeSingle();
  if (!data) throw new SmsError(404, "not_found", "That client is not in this barn.");
  return deliverText({ stableId: input.stableId, accountId: input.accountId, role: input.role, clientId: input.clientId, invoiceId: input.invoiceId, to: data.phone, text: input.text });
}

export async function textInvoice(input: { stableId: string; accountId: string; role?: string; invoiceId: string }) {
  const { data: invoice, error } = await supabase.from("billing_invoices").select("id,stable_id,client_id,number,status,total_cents,amount_paid_cents,due_on,pay_token,bill_to").eq("id", input.invoiceId).eq("stable_id", input.stableId).maybeSingle();
  if (error || !invoice) throw new SmsError(404, "not_found", "That invoice wasn't found.");
  // A $0 invoice is marked paid as soon as it is sent. It can still be texted.
  const sentAlready = invoice.status === "open" || (invoice.status === "paid" && Number(invoice.total_cents) === 0);
  if (!sentAlready) throw new SmsError(409, "invoice_not_open", "Send the invoice before texting it.");
  const { data: stable } = await supabase.from("member_stables").select("name").eq("id", input.stableId).maybeSingle();
  let phone = "";
  if (invoice.client_id) {
    const { data: client } = await supabase.from("billing_clients").select("phone").eq("id", invoice.client_id).eq("stable_id", input.stableId).maybeSingle();
    phone = client?.phone ?? "";
  }
  if (!phone && invoice.bill_to && typeof invoice.bill_to === "object") phone = String((invoice.bill_to as { phone?: string }).phone ?? "");
  let token = typeof invoice.pay_token === "string" ? invoice.pay_token : "";
  if (!token) {
    token = await issuePayToken();
    await supabase.from("billing_invoices").update({ pay_token: token, updated_at: new Date().toISOString() }).eq("id", invoice.id).eq("stable_id", input.stableId);
  }
  const dueCents = Math.max(0, Number(invoice.total_cents) - Number(invoice.amount_paid_cents));
  const amount = (dueCents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
  const due = invoice.due_on ? String(invoice.due_on).slice(0, 10) : "on receipt";
  const text = invoiceSmsText({
    barn: stable?.name || "Your barn",
    number: invoice.number || "Invoice",
    amount,
    due,
    payUrl: `${siteOrigin()}/pay/${token}`,
    includeStop: false,
  });
  return deliverText({
    stableId: input.stableId,
    accountId: input.accountId,
    role: input.role,
    clientId: invoice.client_id,
    invoiceId: invoice.id,
    to: phone,
    text,
  });
}
