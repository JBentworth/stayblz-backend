/**
 * Sends one text from a barn's own number and records the Stayblz usage charge.
 * A missing number, an opt-out, or no card on file stops the send. Nothing is shared across barns.
 */
import { supabase } from "./supabase";
import { issuePayToken, preferShortPayToken } from "./billing/payToken";
import { siteOrigin } from "./site";
import { HELP_REPLY, invoiceSmsPoolText, invoiceSmsText, normalizePhoneE164, normalizeUsPhoneE164, sendSms, smsAvailable, smsPriceCents } from "./sms";
import { requirePaidFeatureConsent } from "./paidFeatures";
import { barnTextingOn, poolOptedOut, routePoolNumber, smsSelfServeNumbersOn } from "./smsPool";
import { SmsError } from "./smsError";
import { usageBillingOn } from "./plans/flags";
import { assertUsageAllowed, recordUsage, UsageCapError } from "./plans/usage";
import { readPlan } from "./plans/store";

export { SmsError };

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
  const { data: taken } = await supabase.from("stable_sms_numbers").select("stable_id").eq("from_e164", phone).maybeSingle();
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

async function barnName(stableId: string) {
  const { data } = await supabase.from("member_stables").select("name").eq("id", stableId).maybeSingle();
  return String(data?.name || "Your barn").trim() || "Your barn";
}

function withBarnPrefix(name: string, text: string) {
  const prefix = `${name}:`;
  return text.startsWith(prefix) || text.startsWith(`${name} :`) ? text : `${prefix} ${text}`;
}

async function hasPaymentMethod(accountId: string) {
  const { data } = await supabase.from("billing_methods").select("id").eq("account_id", accountId).eq("status", "active").limit(1);
  return (data ?? []).length > 0;
}

async function sentBefore(stableId: string, phone: string) {
  const { data } = await supabase.from("sms_messages").select("id").eq("stable_id", stableId).eq("to_e164", phone).eq("direction", "outbound").limit(1);
  return (data ?? []).length > 0;
}

export async function deliverText(input: {
  stableId: string;
  accountId: string;
  clientId?: string | null;
  invoiceId?: string | null;
  to: string;
  text: string;
}) {
  if (!smsAvailable()) throw new SmsError(404, "sms_off", "Texting is off.");
  const dedicated = await assignedNumber(input.stableId);
  const poolOn = smsSelfServeNumbersOn();
  if (!dedicated && !poolOn) throw new SmsError(409, "SMS_NUMBER_REQUIRED", "No dedicated texting number is assigned to this barn yet.");
  if (!dedicated && poolOn && !(await barnTextingOn(input.stableId))) {
    throw new SmsError(409, "SMS_NUMBER_REQUIRED", "Turn on texting for this barn before sending.");
  }
  const to = normalizeUsPhoneE164(input.to);
  if (!to) throw new SmsError(400, "bad_phone", "That client needs a valid US phone number.");
  if (await optedOut(input.stableId, to)) throw new SmsError(409, "opted_out", "This client opted out of texts from this barn.");
  if (!(await hasPaymentMethod(input.accountId))) {
    throw new SmsError(402, "PAYMENT_METHOD_REQUIRED", "Add a card or bank account on file to send text messages.");
  }
  await requirePaidFeatureConsent({ id: input.accountId, role: "member" }, "sms", input.stableId);
  let from = dedicated?.from_e164 ?? "";
  let profileId = dedicated?.messaging_profile_id ?? null;
  let poolNumberId: string | null = null;
  if (!dedicated && poolOn) {
    const route = await routePoolNumber(input.stableId, to);
    from = route.from;
    profileId = route.messagingProfileId;
    poolNumberId = route.poolNumberId;
    if (await poolOptedOut(poolNumberId, to)) throw new SmsError(409, "opted_out", "This client opted out of texts from this barn.");
  }
  let body = input.text;
  if (poolOn) body = withBarnPrefix(await barnName(input.stableId), body);
  const text = (await sentBefore(input.stableId, to)) || body.includes("Reply STOP") ? body : `${body} Reply STOP to opt out.`;
  if (usageBillingOn()) {
    try {
      await assertUsageAllowed(input.accountId, "texts", 1);
    } catch (error) {
      if (error instanceof UsageCapError) throw new SmsError(402, "USAGE_CAP", error.message);
      throw error;
    }
  }
  const sent = await sendSms({ to, from, text, profileId });
  if (!sent.sent) throw new SmsError(502, "sms_failed", "The text could not be sent.");
  const message = {
    stable_id: input.stableId,
    account_id: input.accountId,
    client_id: input.clientId || null,
    invoice_id: input.invoiceId || null,
    direction: "outbound",
    to_e164: to,
    from_e164: from,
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
  if (usageBillingOn()) {
    const plan = await readPlan(input.accountId);
    await recordUsage({
      accountId: input.accountId,
      kind: "texts",
      quantity: Math.max(1, sent.segments || 1),
      idempotencyKey: `sms-${data.id}`,
      stripeCustomerId: plan?.stripe_customer_id,
    }).catch(() => undefined);
  }
  return { id: data.id as string, to, from, segments: sent.segments, billedCents: sent.billedCents };
}

/** HELP replies are not billed to the barn. */
export async function replyHelp(stableId: string, to: string, from?: string | null, profileId?: string | null) {
  const number = from ? { from_e164: from, messaging_profile_id: profileId ?? null } : await assignedNumber(stableId);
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

export async function textClient(input: { stableId: string; accountId: string; clientId: string; text: string; invoiceId?: string | null }) {
  const { data } = await supabase.from("billing_clients").select("phone").eq("id", input.clientId).eq("stable_id", input.stableId).maybeSingle();
  if (!data) throw new SmsError(404, "not_found", "That client is not in this barn.");
  return deliverText({ stableId: input.stableId, accountId: input.accountId, clientId: input.clientId, invoiceId: input.invoiceId, to: data.phone, text: input.text });
}

export async function textInvoice(input: { stableId: string; accountId: string; invoiceId: string }) {
  const { data: invoice, error } = await supabase.from("billing_invoices").select("id,stable_id,client_id,number,status,total_cents,amount_paid_cents,due_on,pay_token,bill_to").eq("id", input.invoiceId).eq("stable_id", input.stableId).maybeSingle();
  if (error || !invoice) throw new SmsError(404, "not_found", "That invoice wasn't found.");
  if (invoice.status !== "open") throw new SmsError(409, "invoice_not_open", "Send the invoice before texting it.");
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
  } else if (smsSelfServeNumbersOn()) {
    token = await preferShortPayToken(invoice.id, token);
  }
  const dueCents = Math.max(0, Number(invoice.total_cents) - Number(invoice.amount_paid_cents));
  const amount = (dueCents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
  const due = invoice.due_on ? String(invoice.due_on).slice(0, 10) : "on receipt";
  const payUrl = `${siteOrigin()}/pay/${token}`;
  const text = smsSelfServeNumbersOn()
    ? invoiceSmsPoolText({
        barn: stable?.name || "Your barn",
        number: invoice.number || "Invoice",
        amount,
        payUrl,
        includeStop: false,
      })
    : invoiceSmsText({
        barn: stable?.name || "Your barn",
        number: invoice.number || "Invoice",
        amount,
        due,
        payUrl,
        includeStop: false,
      });
  return deliverText({
    stableId: input.stableId,
    accountId: input.accountId,
    clientId: invoice.client_id,
    invoiceId: invoice.id,
    to: phone,
    text,
  });
}
